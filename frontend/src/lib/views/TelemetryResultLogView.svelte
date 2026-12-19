<script lang="ts">
    import type { InspectionRecord, SceneOpticalMetrics, TelemetryPayload } from '../types';

    interface Props {
        currentTelemetry?: TelemetryPayload;
        history?: TelemetryPayload[];
        records?: InspectionRecord[];
        isActive?: boolean;
        realFps?: number;
        realLatencyMs?: number;
        parallelCores?: number;
        serverMemoryMB?: number | null;
        isOnline?: boolean;
        hasCamera?: boolean;
        sceneOptical?: SceneOpticalMetrics;
        onRefresh?: () => void | Promise<void>;
    }

    let {
        currentTelemetry,
        history = [],
        records = [],
        isActive = true,
        realFps = 0,
        realLatencyMs = 0,
        parallelCores = 0,
        serverMemoryMB = null,
        isOnline = false,
        hasCamera = false,
        sceneOptical = undefined,
        onRefresh
    }: Props = $props();

    // Result log: DB records come from the parent polling loop; localStorage is
    // only a fallback for mock-video sessions with no PostgreSQL backend.
    let localFallback = $state<InspectionRecord[]>([]);
    let loadedFallback = false;
    let searchTerm = $state('');
    let statusFilter = $state<'ALL' | 'PASS' | 'REVIEW' | 'REJECT'>('ALL');
    const statusFilters = ['ALL', 'PASS', 'REVIEW', 'REJECT'] as const;
    let selectedRecord = $state<InspectionRecord | null>(null);

    function loadLocalFallback() {
        if (typeof localStorage === 'undefined') return;
        try {
            const raw = localStorage.getItem('bawal_audit_records');
            if (!raw) return;
            const auditList = JSON.parse(raw);
            if (!Array.isArray(auditList) || auditList.length === 0) return;
            localFallback = auditList.map((a: any, idx: number) => ({
                id: String(a.frame_id || idx + 1),
                device_id: a.device_id || 'MOCK_VIDEO_CAM',
                created_at: a.timestamp || new Date().toISOString(),
                temperature: a.surface_temp || 25.0,
                is_spoiled: a.verdict === 'REJECTED',
                t_safe_hours: a.t_safe_hours || 8.0,
                engine_pipeline: a.engine_pipeline || 'YOLOv8s-INT8',
                image_s3_uri: a.image_path || '',
                inspection_foods: (a.detections || []).map((d: any) => ({
                    food_name: d.class_name || 'food_item',
                    similarity_rate: Number(d.confidence <= 1 ? d.confidence : d.confidence / 100) || 0.8,
                    spoilage_score: d.freshness_score ? Math.max(0, 100 - d.freshness_score) : 0,
                    is_spoiled: d.freshness_score ? d.freshness_score < 50 : false
                }))
            }));
        } catch {}
    }

    $effect(() => {
        if (isActive && !loadedFallback && records.length === 0) {
            loadedFallback = true;
            loadLocalFallback();
        }
    });

    let allRecords = $derived(records.length > 0 ? records : localFallback);

    async function refresh() {
        if (onRefresh) {
            await onRefresh();
        }
        loadLocalFallback();
    }

    let filteredRecords = $derived(
        allRecords.filter(r => {
            const term = searchTerm.trim().toLowerCase();
            const name = (r.device_id || '').toLowerCase();
            const foods = (r.inspection_foods || []).map(f => (f.food_item?.name || '').toLowerCase()).join(' ');
            if (term && !r.id.toLowerCase().includes(term) && !name.includes(term) && !foods.includes(term)) {
                return false;
            }
            const isReject = r.is_spoiled || Boolean(r.inspection_foods?.some(f => f.status === 'REJECT'));
            const isReview = Boolean(r.inspection_foods?.some(f => f.status === 'REVIEW'));
            if (statusFilter === 'REJECT') return isReject;
            if (statusFilter === 'REVIEW') return !isReject && isReview;
            if (statusFilter === 'PASS') return !isReject && !isReview;
            return true;
        })
    );

    // ---- All-round telemetry (works for ESP32, phone/local camera, relay, mock) ----
    let isMock = $derived(
        Boolean(currentTelemetry?.is_mock_active) ||
        currentTelemetry?.source_type === 'mock_video' ||
        currentTelemetry?.device_id === 'MOCK_VIDEO_CAM' ||
        Boolean(currentTelemetry?.device_id?.startsWith('MOCK_'))
    );
    let sourceType = $derived(currentTelemetry?.source_type || (isMock ? 'mock_video' : 'live_esp32'));
    let sourceLabel = $derived.by(() => {
        if (sourceType === 'device_camera') return 'Phone / Local Camera';
        if (sourceType === 'live_camera') return 'Live Camera Stream';
        if (sourceType === 'mock_video') return 'Mock Video Simulation';
        if (sourceType === 'live_esp32') return 'ESP32-S3 Edge Node';
        return 'Telemetry Source';
    });
    let isConnected = $derived(Boolean(currentTelemetry?.is_connected) || isMock);
    let displayFps = $derived(currentTelemetry?.fps != null && currentTelemetry.fps > 0 ? currentTelemetry.fps : realFps);
    let displayWidth = $derived(currentTelemetry?.width || 0);
    let displayHeight = $derived(currentTelemetry?.height || 0);
    let displayCamera = $derived(currentTelemetry?.camera_model || (hasCamera ? 'Active camera' : 'N/A'));

    function formatBytes(bytes: number | null | undefined): string {
        if (bytes == null) return 'N/A';
        if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
        if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${bytes} B`;
    }

    interface Series {
        key: string;
        label: string;
        color: string;
        unit: string;
        current: string;
        avg: string;
        min: string;
        max: string;
        points: string;
    }

    // History is real only — no synthetic points or guessed core loads.
    let chartHistory = $derived.by(() => {
        const device = currentTelemetry?.device_id;
        const type = currentTelemetry?.source_type;
        const filtered = history.filter(pt => (!device || pt.device_id === device) && (!type || pt.source_type === type));
        return filtered.length > 0 ? filtered.slice(-30) : (currentTelemetry ? [currentTelemetry] : []);
    });

    function buildSeries(
        key: string,
        label: string,
        color: string,
        unit: string,
        getter: (pt: TelemetryPayload) => number | null | undefined,
        minScale: number,
        maxScale: number,
        digits = 1
    ): Series | null {
        const raw = chartHistory.map(getter).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        if (raw.length === 0) return null;
        const maxVal = Math.max(...raw);
        const minVal = Math.min(...raw);
        const top = Math.max(maxScale, maxVal || minScale);
        const bottom = Math.min(minScale, minVal);
        const span = Math.max(0.001, top - bottom);
        const points = raw.length < 2
            ? `0,16 100,16`
            : raw.map((value, idx) => {
                const x = (idx / (raw.length - 1)) * 100;
                const y = 32 - Math.max(0, Math.min(1, (value - bottom) / span)) * 32;
                return `${x.toFixed(1)},${y.toFixed(1)}`;
            }).join(' ');
        return {
            key,
            label,
            color,
            unit,
            current: `${raw[raw.length - 1].toFixed(digits)} ${unit}`,
            avg: `${(raw.reduce((a, b) => a + b, 0) / raw.length).toFixed(digits)} ${unit}`,
            min: `${minVal.toFixed(digits)} ${unit}`,
            max: `${maxVal.toFixed(digits)} ${unit}`,
            points
        };
    }

    let series = $derived.by<Series[]>(() => {
        const list: (Series | null)[] = [
            buildSeries('temperature', 'Temperature', '#f59e0b', '°C', pt => pt.temperature, 15, 65),
            buildSeries('cpu_load', 'CPU Load', '#22c55e', '%', pt => pt.cpu_load, 0, 100, 0),
            buildSeries('cpu_core0', 'Core 0 Load', '#38bdf8', '%', pt => pt.cpu_core0_load, 0, 100, 0),
            buildSeries('cpu_core1', 'Core 1 Load', '#a855f7', '%', pt => pt.cpu_core1_load, 0, 100, 0),
            buildSeries('fps', 'Stream FPS', '#6366f1', 'FPS', pt => pt.fps, 0, Math.max(10, displayFps * 1.2), 1)
        ];
        return list.filter((s): s is Series => s !== null);
    });

    let latestTemp = $derived(currentTelemetry?.temperature);
    let latestCpu = $derived(currentTelemetry?.cpu_load);
    let latestRssi = $derived(currentTelemetry?.rssi);
    let latestHeap = $derived(currentTelemetry?.heap_free ?? currentTelemetry?.free_heap);
    let latestInternal = $derived(currentTelemetry?.free_heap_internal);
    let latestPsram = $derived(currentTelemetry?.free_heap_psram);
    let hasHardware = $derived(
        latestTemp != null || latestCpu != null || latestRssi != null ||
        latestHeap != null || latestInternal != null || latestPsram != null ||
        currentTelemetry?.cpu_core0_load != null || currentTelemetry?.cpu_core1_load != null
    );

    let optical = $derived(sceneOptical || currentTelemetry?.scene_optical);

    function getFoodBadge(name: string): { icon: string; label: string } {
        const n = (name || '').toLowerCase();
        if (n.includes('nasi') || n.includes('rice')) return { icon: '🍚', label: 'Rice' };
        if (n.includes('ayam') || n.includes('chicken')) return { icon: '🍗', label: 'Chicken' };
        if (n.includes('tempe')) return { icon: '🥢', label: 'Tempeh' };
        if (n.includes('tahu') || n.includes('tofu')) return { icon: '🧈', label: 'Tofu' };
        if (n.includes('telur') || n.includes('egg')) return { icon: '🍳', label: 'Egg' };
        if (n.includes('kangkung') || n.includes('water_spinach')) return { icon: '🥬', label: 'W. Spinach' };
        if (n.includes('bayam') || n.includes('spinach')) return { icon: '🥗', label: 'Spinach' };
        if (n.includes('pisang') || n.includes('banana')) return { icon: '🍌', label: 'Banana' };
        if (n.includes('jeruk') || n.includes('orange')) return { icon: '🍊', label: 'Orange' };
        if (n.includes('apel') || n.includes('apple')) return { icon: '🍎', label: 'Apple' };
        if (n.includes('ikan') || n.includes('fish') || n.includes('bawal')) return { icon: '🐟', label: 'Fish' };
        return { icon: '🍱', label: name || 'Food' };
    }
</script>

<div class="telemetry-page">
    <section class="telemetry-top-grid">
        <!-- Left: all-round telemetry history from real samples -->
        <div class="card history-card">
            <div class="card-header">
                <div>
                    <span class="card-kicker">ALL-ROUND TELEMETRY</span>
                    <h2>Live Telemetry History</h2>
                    <p class="card-sub">
                        {sourceLabel} · {isConnected ? 'connected' : 'waiting for data'} · no synthetic values
                    </p>
                </div>
                <div class="status-pills">
                    <span class="pill" class:online={isConnected} class:offline={!isConnected}>
                        <span class="dot"></span>{isConnected ? (isMock ? 'Mock Simulation' : 'Live') : 'Offline'}
                    </span>
                    <span class="pill source">{sourceLabel}</span>
                </div>
            </div>

            {#if !isConnected}
                <div class="empty-state">
                    <span class="empty-icon">📡</span>
                    <strong>Waiting for telemetry</strong>
                    <p>Start an ESP32-S3 node, phone/local camera, or mock video source to populate telemetry history.</p>
                </div>
            {:else if series.length === 0}
                <div class="empty-state">
                    <span class="empty-icon">📊</span>
                    <strong>Waiting for telemetry samples</strong>
                    <p>This source is connected. Sampling will appear here on the next poll.</p>
                </div>
            {:else}
                <div class="series-grid">
                    {#each series as item (item.key)}
                        <div class="series-card">
                            <div class="series-head">
                                <span class="series-label"><span class="series-dot" style={`background:${item.color}`}></span>{item.label}</span>
                                <strong class="series-current" style={`color:${item.color}`}>{item.current}</strong>
                            </div>
                            <svg viewBox="0 0 100 32" class="sparkline" preserveAspectRatio="none" aria-label={`${item.label} sparkline`}>
                                <line x1="0" y1="8" x2="100" y2="8" class="spark-grid" />
                                <line x1="0" y1="16" x2="100" y2="16" class="spark-grid" />
                                <line x1="0" y1="24" x2="100" y2="24" class="spark-grid" />
                                <polyline points={item.points} fill="none" stroke={item.color} stroke-width="2" vector-effect="non-scaling-stroke" />
                            </svg>
                            <div class="series-stats">
                                <span>avg <b>{item.avg}</b></span>
                                <span>min <b>{item.min}</b></span>
                                <span>max <b>{item.max}</b></span>
                            </div>
                        </div>
                    {/each}
                </div>
            {/if}
        </div>

        <!-- Right: source-aware snapshot + hardware sensors -->
        <div class="telemetry-side">
            <div class="card">
                <div class="card-header compact">
                    <div>
                        <span class="card-kicker">SNAPSHOT</span>
                        <h2>Source & Stream</h2>
                    </div>
                </div>
                <dl class="metric-list">
                    <div class="metric-row"><dt>Status</dt><dd class:ok={isConnected} class:off={!isConnected}>{isConnected ? 'Connected' : 'Offline'}</dd></div>
                    <div class="metric-row"><dt>Source</dt><dd>{sourceLabel}</dd></div>
                    <div class="metric-row"><dt>Device</dt><dd class="mono">{currentTelemetry?.device_id || (isConnected ? 'Unknown' : 'Disconnected')}</dd></div>
                    <div class="metric-row"><dt>Camera</dt><dd>{isConnected ? displayCamera : 'N/A'}</dd></div>
                    <div class="metric-row"><dt>Stream FPS</dt><dd>{isConnected && displayFps != null ? `${displayFps.toFixed(1)} FPS` : 'N/A'}</dd></div>
                    <div class="metric-row"><dt>Resolution</dt><dd>{isConnected && displayWidth && displayHeight ? `${displayWidth}×${displayHeight}` : 'N/A'}</dd></div>
                    <div class="metric-row"><dt>Connection</dt><dd>{currentTelemetry?.connection_mode || (isConnected ? 'active' : 'offline')}</dd></div>
                    <div class="metric-row"><dt>Version</dt><dd>{isConnected ? `v${currentTelemetry?.firmware_version || '1.1.0'}` : 'N/A'}</dd></div>
                    <div class="metric-row"><dt>API latency</dt><dd>{realLatencyMs > 0 ? `${realLatencyMs.toFixed(1)} ms` : 'N/A'}</dd></div>
                    <div class="metric-row"><dt>Engine threads</dt><dd>{parallelCores > 0 ? `${parallelCores} vCPU` : 'N/A'}</dd></div>
                    <div class="metric-row"><dt>Server memory</dt><dd>{serverMemoryMB != null && serverMemoryMB > 0 ? `${Math.round(serverMemoryMB)} MB` : 'N/A'}</dd></div>
                </dl>
            </div>

            <div class="card">
                <div class="card-header compact">
                    <div>
                        <span class="card-kicker">SENSORS</span>
                        <h2>Hardware Telemetry</h2>
                    </div>
                </div>
                {#if !hasHardware}
                    <p class="unavailable-note">
                        {isConnected
                            ? `${sourceLabel} does not report MCU sensors. Stream and source telemetry above are live.`
                            : 'No hardware sensor values received yet.'}
                    </p>
                {:else}
                    <dl class="metric-list">
                        <div class="metric-row"><dt>Node temperature</dt><dd>{latestTemp != null ? `${latestTemp.toFixed(1)} °C` : 'N/A'}</dd></div>
                        <div class="metric-row"><dt>CPU temperature</dt><dd>{currentTelemetry?.cpu_temperature != null ? `${currentTelemetry.cpu_temperature.toFixed(1)} °C` : 'N/A'}</dd></div>
                        <div class="metric-row"><dt>CPU load</dt><dd>{latestCpu != null ? `${latestCpu} %` : 'N/A'}</dd></div>
                        <div class="metric-row"><dt>Core 0 / Core 1</dt><dd>{currentTelemetry?.cpu_core0_load != null || currentTelemetry?.cpu_core1_load != null ? `${currentTelemetry?.cpu_core0_load ?? '--'}% / ${currentTelemetry?.cpu_core1_load ?? '--'}%` : 'N/A'}</dd></div>
                        <div class="metric-row"><dt>RSSI</dt><dd>{latestRssi != null ? `${latestRssi} dBm` : 'N/A'}</dd></div>
                        <div class="metric-row"><dt>Heap free</dt><dd>{formatBytes(latestHeap)}</dd></div>
                        <div class="metric-row"><dt>Internal RAM</dt><dd>{formatBytes(latestInternal)}</dd></div>
                        <div class="metric-row"><dt>PSRAM</dt><dd>{formatBytes(latestPsram)}</dd></div>
                        {#if optical && optical.lux_luminance != null && optical.lux_luminance > 0}
                            <div class="metric-row"><dt>Optical</dt><dd>{optical.lux_luminance.toFixed(0)} lx · {optical.white_balance_status} ({optical.color_temperature}K)</dd></div>
                        {/if}
                    </dl>
                {/if}
            </div>
        </div>
    </section>

    <section class="card result-log-section">
        <div class="result-log-header">
            <div class="title-with-pill">
                <span class="card-heading">Result Log</span>
                <span class="count-badge">{filteredRecords.length} records</span>
            </div>
            <div class="table-actions-strip">
                <div class="status-filters">
                    {#each statusFilters as option}
                        <button type="button" class="filter-pill" class:active={statusFilter === option} onclick={() => (statusFilter = option)}>
                            {option === 'ALL' ? 'All' : option[0] + option.slice(1).toLowerCase()}
                        </button>
                    {/each}
                </div>
                <input type="text" placeholder="Search device or food..." bind:value={searchTerm} class="log-search-input" />
                <button type="button" class="action-btn" onclick={() => void refresh()}>↻ Refresh</button>
            </div>
        </div>

        <div class="table-container">
            <table class="result-table">
                <thead>
                    <tr>
                        <th>ID</th>
                        <th>Timestamp</th>
                        <th>Food Composition</th>
                        <th>Source / Temp</th>
                        <th>Status</th>
                    </tr>
                </thead>
                <tbody>
                    {#if filteredRecords.length === 0}
                        <tr><td colspan="5" class="empty-cell">No inspection records match the current filter.</td></tr>
                    {:else}
                        {#each filteredRecords as rec (rec.id)}
                            <tr class="log-row" onclick={() => (selectedRecord = rec)}>
                                <td><span class="id-badge">#{rec.id.slice(0, 8).toUpperCase()}</span></td>
                                <td>
                                    <span class="time-text">{new Date(rec.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                                    <span class="date-sub">{new Date(rec.created_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>
                                </td>
                                <td>
                                    <div class="food-grid">
                                        {#if rec.inspection_foods && rec.inspection_foods.length > 0}
                                            {#each rec.inspection_foods as food}
                                                {@const badge = getFoodBadge(food.food_item?.name || 'Food')}
                                                <span class="food-chip {food.status?.toLowerCase() || 'pass'}">{badge.icon} {badge.label}</span>
                                            {/each}
                                        {:else}
                                            <span class="food-chip pass">🍱 Meal Tray</span>
                                        {/if}
                                    </div>
                                </td>
                                <td>
                                    {#if rec.device_id === 'MOCK_VIDEO_CAM' || rec.device_id?.startsWith('MOCK_') || rec.source_type === 'mock_video'}
                                        <span class="source-chip">🎬 Mock Sim</span>
                                    {:else if rec.source_type === 'device_camera'}
                                        <span class="source-chip">📱 Phone Camera</span>
                                    {:else if rec.temperature != null}
                                        <span class="source-chip">🌡️ {rec.temperature.toFixed(1)}°C</span>
                                    {:else}
                                        <span class="source-chip">📷 Camera</span>
                                    {/if}
                                </td>
                                <td>
                                    {#if rec.is_spoiled || rec.inspection_foods?.some(f => f.status === 'REJECT')}
                                        <span class="status-badge reject">REJECT</span>
                                    {:else if rec.inspection_foods?.some(f => f.status === 'REVIEW')}
                                        <span class="status-badge review">REVIEW</span>
                                    {:else}
                                        <span class="status-badge pass">PASS</span>
                                    {/if}
                                </td>
                            </tr>
                        {/each}
                    {/if}
                </tbody>
            </table>
        </div>
    </section>

    {#if selectedRecord}
        <div class="modal-backdrop" role="dialog" aria-modal="true">
            <button type="button" class="modal-scrim" aria-label="Close" onclick={() => (selectedRecord = null)}></button>
            <div class="modal-card">
                <div class="modal-header">
                    <div>
                        <h3>Inspection #{selectedRecord.id.slice(0, 12)}</h3>
                        <span class="date-sub">{new Date(selectedRecord.created_at).toLocaleString()}</span>
                    </div>
                    <button type="button" class="modal-close-btn" onclick={() => (selectedRecord = null)}>✕</button>
                </div>
                <div class="modal-body">
                    <dl class="metric-list">
                        <div class="metric-row"><dt>Device</dt><dd class="mono">{selectedRecord.device_id}</dd></div>
                        <div class="metric-row"><dt>Source</dt><dd>{selectedRecord.source_type || 'live_esp32'}</dd></div>
                        <div class="metric-row"><dt>Engine</dt><dd>{selectedRecord.engine_pipeline || 'YOLOv8s-INT8'}</dd></div>
                        <div class="metric-row"><dt>Verdict</dt><dd>{selectedRecord.is_spoiled ? 'REJECT' : 'PASS'}</dd></div>
                        <div class="metric-row"><dt>Safe window</dt><dd>{selectedRecord.t_safe_hours?.toFixed?.(1) ?? 'N/A'} h</dd></div>
                        <div class="metric-row"><dt>Temperature</dt><dd>{selectedRecord.temperature != null ? `${selectedRecord.temperature.toFixed(1)} °C` : 'N/A'}</dd></div>
                    </dl>
                    <pre class="json-viewer">{JSON.stringify(selectedRecord, null, 2)}</pre>
                </div>
            </div>
        </div>
    {/if}
</div>

<style>
    .telemetry-page { display: flex; flex-direction: column; gap: 16px; width: 100%; }
    .card {
        background: var(--bg-card); border: 1px solid var(--border-card);
        border-radius: var(--radius-md); box-shadow: var(--shadow-card); padding: 16px 20px;
    }
    .telemetry-top-grid { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 16px; align-items: start; }
    @media (max-width: 1100px) { .telemetry-top-grid { grid-template-columns: 1fr; } }
    .card-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
    .card-header.compact { margin-bottom: 8px; }
    .card-kicker { font-size: 0.62rem; font-weight: 800; letter-spacing: 0.08em; color: var(--accent-blue, #3b82f6); }
    .card-header h2 { margin: 2px 0 0; font-size: 1rem; color: var(--text-primary); }
    .card-sub { margin: 4px 0 0; font-size: 0.74rem; color: var(--text-muted); }
    .status-pills { display: flex; gap: 8px; flex-wrap: wrap; }
    .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 0.7rem; font-weight: 700; border: 1px solid var(--border-subtle); background: var(--bg-inset); color: var(--text-secondary); }
    .pill .dot { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8; }
    .pill.online { color: #10b981; border-color: rgba(16, 185, 129, 0.35); }
    .pill.online .dot { background: #10b981; }
    .pill.offline { color: #ef4444; border-color: rgba(239, 68, 68, 0.35); }
    .pill.offline .dot { background: #ef4444; }
    .pill.source { color: var(--text-primary); }
    .empty-state { min-height: 260px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; text-align: center; color: var(--text-muted); background: var(--bg-inset); border: 1px dashed var(--border-subtle); border-radius: var(--radius-md); padding: 24px; }
    .empty-icon { font-size: 1.6rem; }
    .empty-state p { margin: 0; max-width: 420px; font-size: 0.76rem; }
    .series-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
    .series-card { background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .series-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .series-label { display: inline-flex; align-items: center; gap: 6px; font-size: 0.74rem; font-weight: 700; color: var(--text-secondary); }
    .series-dot { width: 8px; height: 8px; border-radius: 50%; }
    .series-current { font-size: 0.9rem; font-family: var(--font-mono); }
    .sparkline { width: 100%; height: 56px; display: block; background: transparent; }
    .spark-grid { stroke: var(--border-subtle); stroke-width: 1; vector-effect: non-scaling-stroke; }
    .series-stats { display: flex; justify-content: space-between; gap: 6px; font-size: 0.66rem; color: var(--text-muted); font-family: var(--font-mono); }
    .series-stats b { color: var(--text-primary); }
    .telemetry-side { display: flex; flex-direction: column; gap: 16px; }
    .metric-list { margin: 0; display: flex; flex-direction: column; }
    .metric-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px dashed var(--border-subtle); }
    .metric-row:last-child { border-bottom: none; }
    .metric-row dt { font-size: 0.76rem; color: var(--text-muted); font-weight: 600; }
    .metric-row dd { margin: 0; font-size: 0.78rem; font-weight: 700; color: var(--text-primary); text-align: right; overflow-wrap: anywhere; }
    .metric-row dd.mono { font-family: var(--font-mono); }
    .metric-row dd.ok { color: #10b981; }
    .metric-row dd.off { color: #ef4444; }
    .unavailable-note { margin: 0; font-size: 0.76rem; line-height: 1.5; color: var(--text-muted); background: var(--bg-inset); border-radius: var(--radius-sm); padding: 12px; }
    .result-log-header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
    .title-with-pill { display: flex; align-items: center; gap: 10px; }
    .card-heading { font-size: 0.95rem; font-weight: 700; color: var(--text-primary); }
    .count-badge { font-size: 0.68rem; padding: 2px 8px; border-radius: 999px; background: var(--bg-inset); color: var(--text-muted); border: 1px solid var(--border-subtle); }
    .table-actions-strip { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .status-filters { display: flex; gap: 4px; background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: 999px; padding: 3px; }
    .filter-pill { border: none; background: transparent; color: var(--text-muted); font-size: 0.7rem; font-weight: 600; padding: 4px 10px; border-radius: 999px; cursor: pointer; }
    .filter-pill.active { background: var(--accent-blue, #3b82f6); color: #fff; }
    .log-search-input { background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); color: var(--text-primary); font-size: 0.74rem; padding: 6px 10px; min-width: 180px; }
    .action-btn { background: var(--bg-card); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); color: var(--text-primary); font-size: 0.72rem; font-weight: 600; padding: 6px 10px; cursor: pointer; }
    .action-btn:hover { border-color: var(--accent-blue, #3b82f6); }
    .table-container { overflow-x: auto; }
    .result-table { width: 100%; border-collapse: collapse; font-size: 0.76rem; }
    .result-table th { text-align: left; padding: 10px 12px; color: var(--text-muted); font-weight: 700; border-bottom: 1px solid var(--border-card); }
    .result-table td { padding: 10px 12px; border-bottom: 1px solid var(--border-subtle); color: var(--text-primary); vertical-align: middle; }
    .empty-cell { text-align: center; color: var(--text-muted); padding: 24px !important; }
    .log-row { cursor: pointer; }
    .log-row:hover { background: var(--bg-inset); }
    .id-badge { font-family: var(--font-mono); font-size: 0.7rem; background: var(--bg-inset); border: 1px solid var(--border-subtle); padding: 2px 6px; border-radius: 4px; }
    .time-text, .date-sub { display: block; }
    .time-text { font-weight: 600; }
    .date-sub { font-size: 0.68rem; color: var(--text-muted); margin-top: 2px; }
    .food-grid { display: flex; flex-wrap: wrap; gap: 4px; }
    .food-chip, .source-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 4px; font-size: 0.68rem; font-weight: 600; background: var(--bg-inset); border: 1px solid var(--border-subtle); }
    .food-chip.pass { border-color: rgba(16, 185, 129, 0.3); }
    .food-chip.review { border-color: rgba(245, 158, 11, 0.35); }
    .food-chip.reject { border-color: rgba(239, 68, 68, 0.35); }
    .status-badge { display: inline-block; padding: 3px 8px; border-radius: 4px; font-size: 0.68rem; font-weight: 800; }
    .status-badge.pass { background: rgba(16, 185, 129, 0.15); color: #10b981; }
    .status-badge.review { background: rgba(245, 158, 11, 0.15); color: #f59e0b; }
    .status-badge.reject { background: rgba(239, 68, 68, 0.15); color: #ef4444; }
    .modal-backdrop { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .modal-scrim { position: absolute; inset: 0; border: none; background: rgba(15, 23, 42, 0.6); cursor: pointer; }
    .modal-card { position: relative; width: min(760px, 100%); max-height: 85vh; overflow: auto; background: var(--bg-card); border: 1px solid var(--border-card); border-radius: var(--radius-lg); box-shadow: 0 20px 50px rgba(0,0,0,0.35); padding: 18px; }
    .modal-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
    .modal-header h3 { margin: 0; font-size: 0.95rem; color: var(--text-primary); }
    .modal-close-btn { border: none; background: var(--bg-inset); color: var(--text-primary); width: 28px; height: 28px; border-radius: 50%; cursor: pointer; }
    .json-viewer { background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); padding: 12px; overflow: auto; font-family: var(--font-mono); font-size: 0.7rem; color: var(--text-secondary); max-height: 320px; }
</style>
