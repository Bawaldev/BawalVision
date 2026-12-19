import http from 'k6/http';
import { check } from 'k6';

// Run in CI against a live backend. Rate limiting is disabled for the runner
// (BAWAL_RATE_LIMIT_RPS=0) so this measures pipeline throughput, not 429s.
const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:18080/api/v1').replace(/\/+$/, '');
const DEVICE_TOKEN = __ENV.DEVICE_TOKEN || '';
const FRAME_FILE = __ENV.FRAME_FILE || '';
const frameBytes = FRAME_FILE ? open(FRAME_FILE, 'b') : null;
const RPS = Number(__ENV.RPS || 40);
const DURATION = __ENV.DURATION || '15s';

export const options = {
    discardResponseBodies: true,
    scenarios: {
        api_load: {
            executor: 'constant-arrival-rate',
            rate: RPS,
            timeUnit: '1s',
            duration: DURATION,
            preAllocatedVUs: Math.max(10, Math.ceil(RPS / 2)),
            maxVUs: Math.max(20, RPS * 2)
        }
    },
    thresholds: {
        http_req_failed: ['rate<0.01'],
        http_req_duration: ['p(95)<500']
    }
};

export default function () {
    const health = http.get(`${BASE_URL}/health`, { tags: { name: 'health' } });
    check(health, { 'health 200': (r) => r.status === 200 });

    const status = http.get(`${BASE_URL}/camera/status`, { tags: { name: 'camera_status' } });
    check(status, { 'camera status 200': (r) => r.status === 200 });

    const telemetry = http.get(`${BASE_URL}/telemetry/latest`, { tags: { name: 'telemetry_latest' } });
    check(telemetry, { 'telemetry 200': (r) => r.status === 200 });

    if (frameBytes) {
        const headers = {
            'Content-Type': 'image/jpeg',
            'X-Device-ID': 'K6_LOAD_TEST',
            'X-Stream-Source': 'LIVE_CAMERA',
            'X-Frame-ID': String(Date.now())
        };
        if (DEVICE_TOKEN) headers['X-Device-Token'] = DEVICE_TOKEN;
        const frame = http.post(`${BASE_URL}/camera/frame`, frameBytes, {
            headers,
            tags: { name: 'camera_frame' }
        });
        check(frame, { 'frame accepted': (r) => r.status === 200 });
    }
}
