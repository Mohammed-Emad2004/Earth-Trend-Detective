# Public Hurghada MODIS archive

The [public site](https://mohammed-emad2004.github.io/Earth-Trend-Detective/) serves a self-contained archive and runs analytical queries in the browser. GitHub Pages hosts the frontend, measurements, and basemap under the same origin. The public archive has its own version and analysis library. The earlier SQL-backed version 6 is documented in [DATA_SOURCES.md](DATA_SOURCES.md).

This release includes **2,525,515 accepted cell-composite measurements** across **866 sampled source cells** and four indicators. The archive preserves gaps, including the absence of accepted day and night LST measurements in October 2022.

## Sources and coverage

- [MOD11A2.061](https://doi.org/10.5067/MODIS/MOD11A2.061) supplies Terra daytime and nighttime land surface temperature, with eight-day composite dates.
- [MOD13A1.061](https://doi.org/10.5067/MODIS/MOD13A1.061) supplies Terra NDVI and EVI at the 16-day composite cadence. Both datasets were read from [Microsoft Planetary Computer](https://planetarycomputer.microsoft.com/catalog?filter=COG).
- The study footprint covers the documented Hurghada bounds. Every fourth native nominal 1 km grid cell is sampled in each direction. Only cells with at least one accepted reading are included. Map markers show geographic cell centers. The coastline basemap uses [Natural Earth land polygons](https://www.naturalearthdata.com/downloads/10m-physical-vectors/10m-land/).
- Temperature is converted from scaled Kelvin to Celsius. The mandatory source QA low two bits must be zero. Vegetation values average the QA-accepted nominal 500 m subpixels within each sampled source cell. Unavailable granules, masked pixels, and rejected readings are stored as missing.
- The date shown for an acquisition is the start of the source composite. The archive contains Terra products from 2003 through 2024. The original Aqua and GHSL layers require the separate fusion dataset.

## Analysis

Each month's reported mean first averages available composites in each source cell. Each cell with a mean contributes equal weight to the regional value. Empty months stay missing. The app fits exploratory ordinary least squares using elapsed days divided by 365.2425. It reports a two-sided Student-t p-value and 95% confidence interval when at least three observed months support inference. Interpretation is limited by seasonality, serial correlation, and changing spatial coverage.

The comparison workflow reports the absolute difference between the means of observed months in two periods with no shared calendar months. Saved results and exported files keep the archive version and selected filters.

## Reproduce and publish

Install Python 3.13 and `numpy`, `rasterio`, `pyproj`, `requests`, `shapely`, and `pyshp` in a local environment. Run these from the repository root:

```sh
python scripts/build_modis_archive.py
python scripts/build_archive_basemap.py
node scripts/check-pages-archive.mjs
```

The downloader resumes out of `backend/.state/`, which is ignored. The published archive consists of the manifest and four little-endian, date-major signed Int16 layers under `public/observations/modis-c61-v1/`. The manifest records granule IDs, scales, dates, sampled cells, counts, and layer SHA-256 checksums. `-32768` marks a missing value. A new release should use a versioned asset directory so cached files remain consistent with their manifest.

GitHub Actions verifies these committed files and builds the Pages site with `VITE_STANDALONE=true` and hash routing. The build consumes the checked-in archive and does not need access to the upstream archive or the team's database. For local preview, set `VITE_STANDALONE=true` and run `npm run dev`.
