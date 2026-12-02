"""Build the read-only Pages archive from public MODIS collection 6.1 COGs.

Run with Python 3.13 and numpy, rasterio, pyproj, requests. The ignored work
cache makes interrupted extraction resumable. Only the finished archive is public.
"""

import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta
from hashlib import sha256
from pathlib import Path
from threading import Lock
from time import sleep, time

import numpy as np
import rasterio
import requests
from pyproj import Transformer
from rasterio.windows import Window
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / 'backend/.state/modis-c61-2003-2024-v1'
OUTPUT = ROOT / 'public/observations/modis-c61-v1'
HOST = 'https://planetarycomputer.microsoft.com'
BOUNDS = (32.610305, 26.6875, 33.977004, 27.554167)
STRIDE = 4
MISSING = -32768
START, END = date(2003, 1, 1), date(2024, 12, 31)
PRODUCTS = {'MOD11A2': 'modis-11A2-061', 'MOD13A1': 'modis-13A1-061'}
BANDS = {
    'MOD11A2': [('terra_lst_day_c', 'LST_Day_1km', 'QC_Day', 0.01),
                ('terra_lst_night_c', 'LST_Night_1km', 'QC_Night', 0.01)],
    'MOD13A1': [('terra_ndvi', '500m_16_days_NDVI', '500m_16_days_VI_Quality', 0.0001),
                ('terra_evi', '500m_16_days_EVI', '500m_16_days_VI_Quality', 0.0001)],
}
ID = re.compile(r'^(MOD11A2|MOD13A1)\.A(\d{4})(\d{3})\.(h\d{2}v\d{2})\.061\.')
HTTP = requests.Session()
HTTP.mount('https://', HTTPAdapter(max_retries=Retry(
    total=5, backoff_factor=1, status_forcelist=[429, 500, 502, 503, 504],
)))
TOKENS = {}
TOKEN_LOCK = Lock()


def get(url, **params):
    response = HTTP.get(url, params=params, timeout=40)
    response.raise_for_status()
    return response.json()


def catalogue():
    saved = CACHE / 'catalogue.json'
    if saved.exists():
        return json.loads(saved.read_text(encoding='utf-8'))
    result = {}
    for product, collection in PRODUCTS.items():
        for year in range(START.year, END.year + 1):
            url = HOST + '/api/stac/v1/search'
            params = {
                'collections': collection, 'bbox': ','.join(map(str, BOUNDS)), 'limit': 100,
                'datetime': f'{year}-01-01T00:00:00Z/{year}-12-31T23:59:59Z',
            }
            while url:
                page = get(url, **params)
                for item in page['features']:
                    match = ID.match(item['id'])
                    if not match or match[1] != product:
                        continue  # These collections include both Terra and Aqua.
                    day = date(int(match[2]), 1, 1) + timedelta(days=int(match[3]) - 1)
                    if not START <= day <= END:
                        continue
                    key = (product, day.isoformat(), match[4])
                    asset_names = {band for _, value, qa, _ in BANDS[product] for band in (value, qa)}
                    if key not in result or result[key]['id'] < item['id']:
                        result[key] = {
                            'id': item['id'], 'product': product, 'day': day.isoformat(), 'tile': match[4],
                            'assets': {asset: item['assets'][asset]['href'] for asset in sorted(asset_names)},
                        }
                url = next((link['href'] for link in page['links'] if link['rel'] == 'next'), None)
                params = {}
            print(f'Indexed {product} {year}', flush=True)
    items = list(result.values())
    saved.write_text(json.dumps(items), encoding='utf-8')
    return items


def signed(url):
    account = url.split('/')[2].split('.')[0]
    container = url.split('/')[3]
    key = f'{account}/{container}'
    with TOKEN_LOCK:
        deadline, token = TOKENS.get(key, (0, ''))
        if deadline <= time():
            payload = get(f'{HOST}/api/sas/v1/token/{key}', timestamp=int(time()))
            token = payload['token']
            TOKENS[key] = (time() + 35 * 60, token)
    return f'{url}?{token}'


def raster(url, function):
    for attempt in range(3):
        try:
            link = signed(url)
            if attempt == 2:
                # A failed range read can remain in GDAL's shared cache. Read the
                # same signed source as a complete TIFF on the final attempt.
                response = requests.get(link, timeout=40)
                response.raise_for_status()
                with rasterio.io.MemoryFile(response.content) as file, file.open() as image:
                    return function(image)
            with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR', GDAL_HTTP_TIMEOUT='15',
                              CPL_VSIL_CURL_USE_HEAD='NO', GDAL_HTTP_MAX_RETRY='1'), rasterio.open(link) as image:
                return function(image)
        except (rasterio.errors.RasterioError, requests.RequestException):
            if attempt == 2:
                raise RuntimeError(f'Unable to read public raster {url}') from None
            sleep(attempt + 1)


def sampled_grid(image):
    rows, cols = np.meshgrid(np.arange(0, image.height, STRIDE), np.arange(0, image.width, STRIDE), indexing='ij')
    x, y = image.transform * (cols.ravel() + 0.5, rows.ravel() + 0.5)
    longitude, latitude = Transformer.from_crs(image.crs, 'EPSG:4326', always_xy=True).transform(x, y)
    west, south, east, north = BOUNDS
    keep = (longitude >= west) & (longitude <= east) & (latitude >= south) & (latitude <= north)
    return rows.ravel()[keep], cols.ravel()[keep], longitude[keep], latitude[keep]


def read_pixels(image, rows, cols, factor):
    top, left = int(rows.min()) * factor, int(cols.min()) * factor
    bottom, right = (int(rows.max()) + 1) * factor, (int(cols.max()) + 1) * factor
    if bottom > image.height or right > image.width or image.width != 1200 * factor or image.height != 1200 * factor:
        raise ValueError('Unexpected MODIS tile dimensions')
    values = image.read(1, window=Window(left, top, right - left, bottom - top), masked=True)
    mask = np.ma.getmaskarray(values)
    return np.stack([values.data[rows * factor - top + y, cols * factor - left + x]
                     for y in range(factor) for x in range(factor)]), np.stack([
        mask[rows * factor - top + y, cols * factor - left + x]
        for y in range(factor) for x in range(factor)
    ])


def extract(item, grids):
    product, tile = item['product'], item['tile']
    target = CACHE / f"{item['id']}.npz"
    if target.exists():
        return target
    rows, cols, _, _ = grids[tile]
    factor = 1 if product == 'MOD11A2' else 2
    quality = {}
    arrays = {}
    for indicator, value, qa, _ in BANDS[product]:
        if qa not in quality:
            # A zero QA code is meaningful even when the hosted TIFF declares 0 as nodata.
            quality[qa] = raster(item['assets'][qa], lambda image: read_pixels(image, rows, cols, factor)[0])
        raw, masked = raster(item['assets'][value], lambda image: read_pixels(image, rows, cols, factor))
        good = (~masked) & ((quality[qa] & 3) == 0)
        if factor == 1:
            valid = good[0] & (raw[0] >= 7500)
            scaled = raw[0].astype(np.int32) * 2 - 27315  # 0.02 K → hundredths of °C.
        else:
            valid_pixels = good & (raw >= -2000) & (raw <= 10000)
            count = valid_pixels.sum(axis=0)
            valid = count > 0
            scaled = np.rint(np.where(valid_pixels, raw, 0).sum(axis=0) / np.maximum(1, count))
        valid &= (scaled > MISSING) & (scaled <= np.iinfo(np.int16).max)
        arrays[indicator] = np.where(valid, scaled, MISSING).astype('<i2')
    temporary = target.with_suffix('.tmp.npz')
    np.savez_compressed(temporary, **arrays)
    temporary.replace(target)
    return target


def assemble(items, extracted, grids):
    cells, ranges = [], {}
    for tile, (rows, cols, longitude, latitude) in grids.items():
        offset = len(cells)
        for row, col, lng, lat in zip(rows, cols, longitude, latitude, strict=True):
            cells.append([f'{tile}:{row}:{col}', round(float(lng), 6), round(float(lat), 6)])
        ranges[tile] = slice(offset, len(cells))
    print(f'Extracted {len(cells)} source-grid centers', flush=True)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    layers, retained = {}, np.zeros(len(cells), dtype=bool)
    for product, descriptors in BANDS.items():
        selected = [(item, path) for item, path in zip(items, extracted, strict=True) if item['product'] == product]
        expected = [date(y, 1, 1) + timedelta(days=d) for y in range(START.year, END.year + 1)
                    for d in range(0, 46 * 8 if product == 'MOD11A2' else 23 * 16, 8 if product == 'MOD11A2' else 16)]
        days = [day.isoformat() for day in expected]
        indexed_days = {item['day'] for item, _ in selected}
        if not indexed_days <= set(days) or {int(day[:4]) for day in indexed_days} != set(range(START.year, END.year + 1)):
            raise RuntimeError(f'Unexpected {product} catalogue date coverage')
        day_index = {day: i for i, day in enumerate(days)}
        arrays = {indicator: np.full((len(days), len(cells)), MISSING, dtype='<i2')
                  for indicator, *_ in descriptors}
        for item, path in selected:
            with np.load(path) as values:
                for indicator, layer in arrays.items():
                    layer[day_index[item['day']], ranges[item['tile']]] = values[indicator]
        for indicator, _, _, scale in descriptors:
            retained |= np.any(arrays[indicator] != MISSING, axis=0)
            layers[indicator] = (days, scale, arrays[indicator])

    descriptors = {}
    for indicator, (days, scale, dense) in layers.items():
        data = dense[:, retained]
        present = data != MISSING
        count = int(present.sum())
        if not count:
            raise RuntimeError(f'No quality-screened values for {indicator}')
        binary = data.tobytes()
        file = f'{indicator}.bin'
        (OUTPUT / file).write_bytes(binary)
        descriptors[indicator] = {
            'file': file, 'sha256': sha256(binary).hexdigest(), 'dates': days, 'scale': scale,
            'present': count, 'mean': round(float(data[present].mean()) * scale, 8),
        }
        print(f'{indicator}: {count:,} observations of {data.size:,} slots', flush=True)

    metadata = {
        'format': 1, 'id': 'hurghada-modis-c61', 'version': 202412, 'missing': MISSING,
        'cells': [cell for cell, keep in zip(cells, retained, strict=True) if keep], 'layers': descriptors,
        'sources': PRODUCTS, 'sourceGranules': {product: sorted(item['id'] for item in items if item['product'] == product)
                                                for product in PRODUCTS},
    }
    temp = OUTPUT / 'manifest.tmp'
    temp.write_text(json.dumps(metadata, separators=(',', ':'), allow_nan=False) + '\n', encoding='utf-8')
    temp.replace(OUTPUT / 'manifest.json')


def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    items = catalogue()
    grids = {}
    for item in sorted(items, key=lambda item: item['tile']):
        if item['product'] == 'MOD11A2' and item['tile'] not in grids:
            grid = raster(item['assets']['LST_Day_1km'], sampled_grid)
            if len(grid[0]):
                grids[item['tile']] = grid
                print(f"{item['tile']}: {len(grid[0])} native centers", flush=True)
    items = [item for item in items if item['tile'] in grids]
    pending = items
    extracted = {}
    with ThreadPoolExecutor(max_workers=24) as pool:
        for attempt in range(3):
            futures = {pool.submit(extract, item, grids): item for item in pending}
            pending = []
            for future in as_completed(futures):
                item = futures[future]
                try:
                    extracted[item['id']] = future.result()
                except RuntimeError:
                    pending.append(item)
                    continue
                if len(extracted) % 50 == 0 or len(extracted) == len(items):
                    print(f'Extracted {len(extracted)}/{len(items)} Terra granules', flush=True)
            if not pending:
                break
            print(f'Retrying {len(pending)} incomplete granules (pass {attempt + 1})', flush=True)
    if pending:
        raise RuntimeError(f'Unreachable granules: {[item["id"] for item in pending]}')
    assemble(items, [extracted[item['id']] for item in items], grids)


if __name__ == '__main__':
    main()
