"""Generate a small local basemap from the public-domain Natural Earth land layer."""

import json
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import requests
import shapefile
from shapely.geometry import box, mapping, shape

source = 'https://naturalearth.s3.amazonaws.com/10m_physical/ne_10m_land.zip'
response = requests.get(source, timeout=30)
response.raise_for_status()
clip = box(28, 23, 38, 32)
features = []
with ZipFile(BytesIO(response.content)) as archive, shapefile.Reader(shp=BytesIO(archive.read('ne_10m_land.shp'))) as reader:
    for record in reader.iterShapes():
        if not clip.intersects(box(*record.bbox)):
            continue
        land = shape(record.__geo_interface__).intersection(clip).simplify(0.002)
        if not land.is_empty and land.geom_type in ('Polygon', 'MultiPolygon'):
            features.append({'type': 'Feature', 'geometry': mapping(land), 'properties': {}})

if not features:
    raise RuntimeError('No Natural Earth land intersected the study region')
target = Path(__file__).resolve().parents[1] / 'src/data/archive-land.json'
target.write_text(json.dumps({'type': 'FeatureCollection', 'features': features}, separators=(',', ':')) + '\n',
                  encoding='utf-8')
print(f'Bundled {len(features)} Natural Earth land features')
