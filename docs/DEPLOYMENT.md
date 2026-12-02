# Optional FastAPI and SQL Server deployment

The [public GitHub Pages site](PAGES_ARCHIVE.md) uses the bundled MODIS archive. This guide applies to running the original FastAPI and certified SQL Server dataset as a separate deployment. The earlier Windows supervisor used a Quick Tunnel and depended on a personal computer staying on.

## Restore the database on the host

Restore the team's `earthtrend_db` backup on a compatible, production-licensed SQL Server installation with persistent storage and backups. For a managed SQL service that uses BACPAC imports, check schema and SQL compatibility before importing. If the backup is unavailable, recover the original fusion CSV and its audit file and follow the [backend import and certification commands](../backend/README.md). Keep database backups, source data, and secrets in private storage.

Verify the restored certificate and active dataset before exposing the service. The existing v6 release covers 7,317,772 records across 7,231 cells from 2003-01-01 through 2024-12-26. See [data provenance](DATA_SOURCES.md) and [database verification](DATABASE.md).

## Run the API container

Build the Docker image from `backend/` and deploy it with a host-managed restart policy, persistent database connectivity, and a permanent HTTPS URL. Keep at least one replica running if the host supports scaling to zero. Set the liveness probe to `/health` and the readiness probe to `/api/v1/health/readiness`. The readiness check requires a reachable database, the current Alembic revision, and an active certified dataset.

```sh
docker build -t earthtrend-api backend
```

Set these variables on the backend host. Use the host secret store for login credentials.

| Variable | Purpose |
| --- | --- |
| `SQL_SERVER` | Network address of the hosted SQL Server, e.g. `tcp:database.example.com,1433` |
| `SQL_DATABASE` | `earthtrend_db` by default |
| `SQL_USER`, `SQL_PASSWORD` | SQL login with the database permissions needed for the API |
| `SQL_ENCRYPT`, `SQL_TRUST_SERVER_CERTIFICATE` | Defaults are `true` and `false`, respectively. Use trusted TLS certificates. |
| `CORS_ORIGINS` | `https://mohammed-emad2004.github.io` |
| `PORT` | Host-supplied HTTP port, default `8000` |

Leave `IMPORT_API_KEY` unset on the public API unless import submission is explicitly needed. Run database administration from a separate operator session with its own access.

## Publish the frontend

For a separate API-backed frontend, build Vite with `VITE_API_BASE_URL` set to the permanent HTTPS origin and `VITE_STANDALONE=false`. Confirm API readiness and the frontend CORS origin before publishing. Verify the published Overview, map, and an analysis in a fresh browser session.

## Local development

The local build still defaults to `http://127.0.0.1:8000` and can point at a different API from Settings. With the SQL login variables unset, the backend continues to use Windows Integrated Authentication.
