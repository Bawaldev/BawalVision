# BawalVision

Industrial food-tray inspection: ESP32-S3 camera node → C++20 Crow/OpenCV/ONNX backend → SvelteKit dashboard. Optional AWS Lambda inference and camera relays for HTTPS/mobile viewing.

## Layout

| Path | What it is |
| --- | --- |
| `services/` | C++20 Crow backend, SHM frame pipeline, ONNX YOLOv8 INT8 inference, PDF reports, Lambda handler |
| `edge/` | ESP32-S3 FreeRTOS firmware (camera stream, telemetry, Wi-Fi provisioning, LVGL display) |
| `frontend/` | SvelteKit 5 + TypeScript dashboard |
| `relay/` | Node WebSocket camera relay (Oracle VM fallback) |
| `relay-cloudflare/` | Cloudflare Worker + Durable Object camera relay (primary) |
| `ml/` | Training/quantization scripts and ONNX models |
| `deploy/` | Docker Compose, Dockerfiles, database schema |
| `scripts/` | `just` recipes and helper scripts |
| `hardware/` | Board layout, schematic, BOM |

## Quick start

```bash
just --list

# Backend + PostgreSQL
just setup-deps
just build-backend
just run-backend          # starts Postgres, runs backend on host
just test-api             # needs a live backend

# Frontend
just install-frontend
just check-frontend
just run-frontend         # http://localhost:5173

# ESP32-S3
just build-edge
just flash-edge-browser   # serve the browser Web Serial flasher
just run-edge /dev/ttyACM0

# Full Docker stack
just compose-up postgres frontend
just compose-build
```

## Documentation

- [`services/README.md`](services/README.md) — C++ backend/vision engine
- [`edge/README.md`](edge/README.md) — ESP32-S3 firmware, pinout, flashing
- [`frontend/README.md`](frontend/README.md) — SvelteKit dashboard
- [`deploy/README.md`](deploy/README.md) — Docker Compose and Lambda deployment
- [`ml/README.md`](ml/README.md) — training and quantization pipeline
- [`relay/README.md`](relay/README.md) and [`relay-cloudflare/README.md`](relay-cloudflare/README.md) — camera relays
- [`hardware/README.md`](hardware/README.md) — board layout, schematic, BOM
- [`docs/api/`](docs/api/README.md) — API payload reference

## Configuration

Copy `.env.example` to `.env` and set at least:

- `WIFI_SSID`, `WIFI_PASS`, `BACKEND_IP`, `BACKEND_PORT`
- `BAWAL_DEVICE_TOKEN`, `BAWAL_ADMIN_TOKEN`
- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`

Optional: `MODEL_PATH` (default `ml/AI1/model/yolov8s_int8/ai1_vision_int8.onnx`), `PUBLIC_CAMERA_RELAY_URL`, `PUBLIC_CAMERA_RELAY_DEVICE`, `BAWAL_LAMBDA_AUTH_TOKEN`.

## API

Base: `http://localhost:8080/api/v1`

- `GET /health`, `GET /database/stats`
- `POST /camera/frame` (JPEG, device auth), `GET /camera/status`, `GET /camera/latest`
- `GET /telemetry/latest`, `POST /telemetry` (device auth)
- `GET /inspections/latest`, `GET /inspections`, `POST /inspections`
- `POST /inspections/batch-zip`, `POST /reports/pdf`
- `GET /devices/status`, `POST /devices/wifi/scan`, `POST /devices/usb/provision`

Ingress auth uses `X-Device-Token`; admin/control endpoints use `X-Admin-Token`.

## Rules

- Never use `-march=native`; CI enforces portable flags.
- Never commit `.env`, raw datasets, `weights/`, or `*.pt`.
- Generated/build artifacts belong in `.cache_trash/` (gitignored).
