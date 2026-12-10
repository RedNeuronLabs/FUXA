import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';

import { ResourceStorageService } from './rcgi/resource-storage.service';
import { ProjectData, ProjectDataCmdType, UploadFile } from '../_models/project';
import { AlarmBaseType, AlarmQuery, AlarmsFilter } from '../_models/alarm';
import { DaqQuery, DocProfile, Hmi, LayoutSettings, Variable, View, ViewType } from '../_models/hmi';
import { Device, DeviceType, FuxaServer, Tag } from '../_models/device';
import { CommanType } from './command.service';
import { Report, ReportFile, ReportsQuery } from '../_models/report';
import { Role } from '../_models/user';
import { ApiKey } from '../_models/apikey';
import { ThemeService } from './theme.service';
import { Utils } from '../_helpers/utils';

export interface HmiTagDescriptor {
    id: string;
    name: string;
    label?: string;
    type?: string;
    address?: string;
    memaddress?: string;
    value?: any;
    description?: string;
}

@Injectable({
    providedIn: 'root'
})
export class BackendAdapterService implements ResourceStorageService, OnDestroy {

    public endPointConfig: string = typeof window !== 'undefined' ? window.location.origin : '';
    public onRefreshProject: () => boolean = () => false;
    public onDeviceValues?: (tags: Variable[]) => void;

    private deviceId = '';
    private scopedToken: string | null = null;
    private isDirty = false;
    private lastSavedHash = '';
    private canvasObserver: MutationObserver | null = null;
    private messageListener: ((event: MessageEvent) => void) | null = null;
    private hmiStreamSocket: WebSocket | null = null;
    private hmiStreamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private hmiStreamReconnectAttempt = 0;
    private hmiStreamDeviceId = '';
    private hmiStreamDestroyed = false;
    private pendingHmiValues = new Map<string, Variable>();

    constructor(
        private http: HttpClient,
        private themeService: ThemeService,
        private ngZone: NgZone
    ) {
        this.deviceId = this.extractDeviceIdFromUrl();
        this.setupPostMessageBridge();
        this.observeCanvasMutations();
        if (typeof window !== 'undefined' && window.location.pathname.endsWith('/view')) {
            this.connectHmiStream(this.deviceId);
        }
    }

    init(_bridge?: any): boolean {
        return true;
    }

    ngOnDestroy(): void {
        this.hmiStreamDestroyed = true;
        this.stopHmiStream();
        if (this.messageListener && typeof window !== 'undefined') {
            window.removeEventListener('message', this.messageListener);
        }
        if (this.canvasObserver) {
            this.canvasObserver.disconnect();
        }
    }

    getAppId(): string {
        return this.deviceId ? `rnl-hmi-${this.deviceId}` : ResourceStorageService.prjresource;
    }

    getActiveDeviceId(): string {
        if (!this.deviceId) {
            this.deviceId = this.extractDeviceIdFromUrl();
        }
        return this.deviceId;
    }

    private extractDeviceIdFromUrl(): string {
        if (typeof window === 'undefined') {
            return '';
        }
        try {
            const url = new URL(window.location.href);
            const fromSearch = url.searchParams.get('deviceId') || url.searchParams.get('device_id');
            if (fromSearch) {
                return fromSearch.trim();
            }
            if (url.hash && url.hash.includes('?')) {
                const hashQuery = new URLSearchParams(url.hash.slice(url.hash.indexOf('?')));
                return (hashQuery.get('deviceId') || hashQuery.get('device_id') || '').trim();
            }
        } catch {
            // ignore malformed URL
        }
        return '';
    }

    private getAuthToken(): string | null {
        if (this.scopedToken) {
            return this.scopedToken;
        }
        if (typeof window !== 'undefined' && window.localStorage) {
            return (
                window.localStorage.getItem('rnl_token') ||
                window.localStorage.getItem('admin_token') ||
                window.localStorage.getItem('token')
            );
        }
        return null;
    }

    private buildHeaders(mode: 'read' | 'write'): HttpHeaders {
        const isViewMode =
            typeof window !== 'undefined' &&
            (window.location.pathname.endsWith('/view') || window.location.pathname.includes('/home'));
        const featureKey =
            mode === 'write'
                ? isViewMode
                    ? 'device:fleet:write'
                    : 'system:admin:write'
                : isViewMode
                  ? 'device:telemetry:read'
                  : 'system:admin:read';

        let headers = new HttpHeaders({
            'Content-Type': 'application/json',
            'X-Feature-Key': featureKey,
            'Skip-Auth': 'true',
            'Skip-Error': 'true'
        });

        const token = this.getAuthToken();
        if (token) {
            headers = headers.set('Authorization', `Bearer ${token}`);
        }
        return headers;
    }

    private setupPostMessageBridge(): void {
        if (typeof window === 'undefined') {
            return;
        }

        this.messageListener = (event: MessageEvent) => {
            if (event.origin !== window.location.origin) {
                return;
            }
            const msg = event.data;
            if (!msg || msg.source !== 'rnl-hmi-host' || typeof msg.type !== 'string') {
                return;
            }

            this.ngZone.run(() => {
                if (msg.type === 'INIT_AUTH' && msg.payload) {
                    const prevDeviceId = this.deviceId;
                    const prevToken = this.scopedToken;
                    if (typeof msg.payload.token === 'string' && msg.payload.token.trim()) {
                        this.scopedToken = msg.payload.token.trim();
                    }
                    if (typeof msg.payload.deviceId === 'string' && msg.payload.deviceId.trim()) {
                        this.deviceId = msg.payload.deviceId.trim();
                    }
                    if (msg.payload.theme === 'light' || msg.payload.theme === 'dark') {
                        this.applyHostTheme(msg.payload.theme);
                    }
                    if (this.deviceId !== prevDeviceId || this.scopedToken !== prevToken) {
                        this.stopHmiStream();
                    }
                    if (window.location.pathname.endsWith('/view')) {
                        this.connectHmiStream(this.deviceId);
                    }
                    if (this.deviceId && this.deviceId !== prevDeviceId && this.onRefreshProject) {
                        this.onRefreshProject();
                    }
                } else if (msg.type === 'THEME_CHANGE' && msg.payload) {
                    this.applyHostTheme(msg.payload.theme);
                }
            });
        };

        window.addEventListener('message', this.messageListener);

        setTimeout(() => {
            this.postToParent('DESIGNER_READY', {
                version: '1.3.6',
                deviceId: this.deviceId
            });
        }, 0);
    }

    private applyHostTheme(theme: 'dark' | 'light'): void {
        const target = theme === 'light' ? ThemeService.ThemeType.Default : ThemeService.ThemeType.Dark;
        this.themeService.setTheme(target);
    }

    private connectHmiStream(deviceId: string): void {
        if (this.hmiStreamDestroyed || typeof window === 'undefined' || !deviceId) return;
        if (this.hmiStreamDeviceId !== deviceId) this.stopHmiStream();
        if (this.hmiStreamSocket && this.hmiStreamSocket.readyState < WebSocket.CLOSING) return;
        if (this.hmiStreamReconnectTimer) {
            clearTimeout(this.hmiStreamReconnectTimer);
            this.hmiStreamReconnectTimer = null;
        }

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const url = new URL(`${protocol}//${window.location.host}/api/device/${encodeURIComponent(deviceId)}/hmi/ws`);
        const token = this.getAuthToken();
        if (token) url.searchParams.set('token', token);

        let socket: WebSocket;
        try {
            socket = new WebSocket(url.toString());
        } catch {
            this.scheduleHmiStreamReconnect(deviceId);
            return;
        }
        this.hmiStreamSocket = socket;
        this.hmiStreamDeviceId = deviceId;

        socket.onopen = () => {
            console.info('[HMI adapter] browser socket connected', { device_id: deviceId });
            if (this.hmiStreamSocket === socket) this.hmiStreamReconnectAttempt = 0;
        };
        socket.onmessage = (event: MessageEvent) => {
            if (this.hmiStreamSocket !== socket) return;
            try {
                const message = JSON.parse(String(event.data));
                const values = Array.isArray(message?.values) ? message.values : [];
                console.info('[HMI adapter] browser message received', {
                    device_id: deviceId,
                    message_device_id: message?.device_id,
                    values_count: values.length
                });
                const variables: Variable[] = [];
                for (const item of values) {
                    if (!item || typeof item.id !== 'string' || !item.id.trim()
                        || !Object.prototype.hasOwnProperty.call(item, 'value')
                        || item.value === undefined) continue;
                    const variable = new Variable(item.id, null, null);
                    variable.value = item.value;
                    variable.timestamp = message.timestamp || item.timestamp || item.ts || Date.now();
                    variables.push(variable);
                }
                if (variables.length > 0) {
                    this.ngZone.run(() => {
                        if (this.onDeviceValues) {
                            this.onDeviceValues(variables);
                        } else {
                            for (const variable of variables) this.pendingHmiValues.set(variable.id, variable);
                        }
                    });
                }
            } catch (error) {
                console.warn('[HMI adapter] browser message parse failed', {
                    device_id: deviceId,
                    message: error instanceof Error ? error.message : String(error)
                });
                // Ignore ping frames and malformed messages.
            }
        };
        socket.onerror = () => socket.close();
        socket.onclose = () => {
            if (this.hmiStreamSocket !== socket) return;
            this.hmiStreamSocket = null;
            this.scheduleHmiStreamReconnect(deviceId);
        };
    }

    private scheduleHmiStreamReconnect(deviceId: string): void {
        if (this.hmiStreamDestroyed || this.hmiStreamReconnectTimer) return;
        const delay = Math.min(15000, 1000 * Math.pow(2, this.hmiStreamReconnectAttempt++));
        this.hmiStreamReconnectTimer = setTimeout(() => {
            this.hmiStreamReconnectTimer = null;
            this.connectHmiStream(deviceId);
        }, delay);
    }

    private stopHmiStream(): void {
        if (this.hmiStreamReconnectTimer) {
            clearTimeout(this.hmiStreamReconnectTimer);
            this.hmiStreamReconnectTimer = null;
        }
        const socket = this.hmiStreamSocket;
        this.hmiStreamSocket = null;
        this.hmiStreamDeviceId = '';
        if (socket) {
            socket.onopen = null;
            socket.onmessage = null;
            socket.onerror = null;
            socket.onclose = null;
            socket.close(1000, 'hmi-view-disposed');
        }
    }

    private postToParent(type: string, payload: Record<string, any>): void {
        if (typeof window === 'undefined' || !window.parent || window.parent === window) {
            return;
        }
        try {
            window.parent.postMessage(
                {
                    source: 'rnl-fuxa-designer',
                    type,
                    payload
                },
                window.location.origin
            );
        } catch {
            // ignore cross-frame post error
        }
    }

    private setDirtyState(nextDirty: boolean): void {
        if (this.isDirty === nextDirty) {
            return;
        }
        this.isDirty = nextDirty;
        this.postToParent('DIRTY_STATE_CHANGED', { isDirty: nextDirty });
    }

    private observeCanvasMutations(): void {
        if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') {
            return;
        }
        const attach = () => {
            const canvas = window.document.getElementById('svgcanvas');
            if (!canvas) {
                setTimeout(attach, 800);
                return;
            }
            this.canvasObserver = new MutationObserver(() => {
                this.setDirtyState(true);
            });
            this.canvasObserver.observe(canvas, {
                childList: true,
                subtree: true,
                attributes: true
            });
        };
        setTimeout(attach, 800);
    }

    private handleHttpError(err: any): Observable<never> {
        if (err instanceof HttpErrorResponse && (err.status === 401 || err.status === 403)) {
            this.postToParent('AUTH_EXPIRED', { status: err.status });
        }
        return throwError(() => err);
    }

    private createDefaultProject(deviceId: string, deviceName?: string, tags?: HmiTagDescriptor[]): ProjectData {
        const prj = new ProjectData();
        prj.name = deviceName || (deviceId ? `device_${deviceId}_hmi` : 'hmi_project');
        prj.hmi = new Hmi();
        prj.hmi.layout = new LayoutSettings();
        prj.hmi.layout.showdev = false;
        prj.hmi.layout.hidenavigation = true;

        const mainView = new View(Utils.getShortGUID('v_'), ViewType.svg, 'MainView');
        mainView.profile = new DocProfile();
        mainView.svgcontent =
            '<svg width="1024" height="768" xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg">' +
            '<g><title>Layer 1</title></g></svg>';
        mainView.items = {};
        prj.hmi.views = [mainView];
        prj.hmi.layout.start = mainView.id;
        prj.devices = {};

        this.mergeDeviceTagsIntoProject(prj, deviceId, deviceName, tags);
        return prj;
    }

    private mergeDeviceTagsIntoProject(
        prj: ProjectData,
        deviceId: string,
        deviceName?: string,
        tags?: HmiTagDescriptor[]
    ): ProjectData {
        if (!prj.devices || typeof prj.devices !== 'object') {
            prj.devices = {};
        }
        const fuxaServer = new Device(FuxaServer.id);
        fuxaServer.name = FuxaServer.name;
        fuxaServer.type = DeviceType.FuxaServer;
        fuxaServer.enabled = false;
        fuxaServer.tags = {};
        if (!prj.server) {
            prj.server = fuxaServer;
        }

        if (Array.isArray(tags)) {
            const devKey = deviceId ? `device_${deviceId}` : 'device_bound';
            const dev = prj.devices[devKey] || new Device(devKey);
            dev.id = devKey;
            dev.name = deviceName || `Device ${deviceId || ''}`.trim();
            dev.enabled = true;
            dev.type = DeviceType.WebAPI;
            dev.polling = 3000;
            dev.property = { address: `/api/device/${deviceId}/hmi` };
            // Rebuild this device's tag map from the current backend response.
            // Keeping tags from the saved FUXA project leaves removed/hidden
            // component input tags visible in the Tag Selection dialog.
            dev.tags = {};

            const initialValues: Variable[] = [];
            for (const raw of tags) {
                if (!raw || !raw.id) {
                    continue;
                }
                const tagName = String(raw.name || raw.label || '');
                const tagId = String(raw.id);
                if (/(?:^|[.:_-])input_\d+(?:$|[.:_-])/i.test(tagName)
                    || /(?:^|[.:_-])input_\d+(?:$|[.:_-])/i.test(tagId)) {
                    continue;
                }
                const t = new Tag(String(raw.id));
                t.name = raw.name || String(raw.id);
                t.label = raw.label || t.name;
                t.type = raw.type || 'number';
                t.address = raw.address || t.name;
                t.memaddress = raw.memaddress || '';
                t.description = raw.description || '';
                dev.tags[t.id] = t;

                if (raw.value !== undefined && raw.value !== null) {
                    const v = new Variable(t.id, null, null);
                    v.value = raw.value;
                    v.timestamp = Date.now();
                    initialValues.push(v);
                }
            }
            prj.devices[devKey] = dev;

            if (initialValues.length > 0 && this.onDeviceValues) {
                setTimeout(() => this.onDeviceValues?.(initialValues), 50);
            }
        }
        return prj;
    }

    private normalizeBackendProjectResponse(raw: any, deviceId: string): ProjectData {
        if (!raw || typeof raw !== 'object') {
            return this.createDefaultProject(deviceId);
        }

        const deviceName: string | undefined = raw.deviceName || raw.device_name || raw.name;
        const tags: HmiTagDescriptor[] | undefined = Array.isArray(raw.tags) ? raw.tags : undefined;
        const candidate = raw.project && typeof raw.project === 'object' ? raw.project : raw;

        if (candidate.hmi && Array.isArray(candidate.hmi.views) && candidate.hmi.views.length > 0) {
            const prj = Object.assign(new ProjectData(), candidate);
            prj.hmi.layout = Object.assign(new LayoutSettings(), prj.hmi.layout || {});
            prj.hmi.layout.showdev = false;
            prj.hmi.layout.hidenavigation = true;
            if (Array.isArray(prj.devices)) {
                prj.devices = ResourceStorageService.defileProject(prj).devices;
            }
            return this.mergeDeviceTagsIntoProject(prj, deviceId, deviceName, tags);
        }

        if (typeof raw.svg_content === 'string' && raw.svg_content.trim()) {
            const prj = this.createDefaultProject(deviceId, deviceName, tags);
            prj.hmi.views[0].svgcontent = raw.svg_content;
            prj.hmi.views[0].items = raw.bindings_json && typeof raw.bindings_json === 'object' ? raw.bindings_json : {};
            return prj;
        }

        return this.createDefaultProject(deviceId, deviceName, tags);
    }

    private serializeForBackend(prj: ProjectData): Record<string, any> {
        const cleanProject = JSON.parse(JSON.stringify(prj));
        if (cleanProject.devices && typeof cleanProject.devices === 'object') {
            for (const devKey of Object.keys(cleanProject.devices)) {
                const tags = cleanProject.devices[devKey]?.tags;
                if (tags && typeof tags === 'object') {
                    for (const tagKey of Object.keys(tags)) {
                        delete tags[tagKey].value;
                    }
                }
            }
        }
        // Strip disabled FUXA subsystems before persisting to backend
        cleanProject.scripts = [];
        cleanProject.alarms = [];
        cleanProject.notifications = [];
        cleanProject.reports = [];
        cleanProject.recipes = [];

        const views: View[] = Array.isArray(cleanProject.hmi?.views) ? cleanProject.hmi.views : [];
        const startViewId = cleanProject.hmi?.layout?.start;
        const primaryView = views.find((v) => v.id === startViewId) || views[0] || null;

        return {
            deviceId: this.getActiveDeviceId(),
            version: cleanProject.version || '1.01',
            name: cleanProject.name || `device_${this.getActiveDeviceId()}_hmi`,
            svg_content: primaryView?.svgcontent || '',
            bindings_json: primaryView?.items || {},
            views,
            project: cleanProject
        };
    }

    getDemoProject(): Observable<any> {
        return of(this.createDefaultProject(this.getActiveDeviceId()));
    }

    getStorageProject(_loadFull = true): Observable<any> {
        const id = this.getActiveDeviceId();
        if (!id) {
            this.setDirtyState(false);
            return of(this.createDefaultProject(''));
        }

        return this.http
            .get<any>(`${this.endPointConfig}/api/device/${encodeURIComponent(id)}/hmi`, {
                headers: this.buildHeaders('read'),
                withCredentials: true
            })
            .pipe(
                map((raw) => {
                    const prj = this.normalizeBackendProjectResponse(raw, id);
                    this.lastSavedHash = JSON.stringify(prj.hmi || {});
                    this.setDirtyState(false);
                    return prj;
                }),
                catchError((err: any) => {
                    if (err instanceof HttpErrorResponse && err.status === 404) {
                        this.setDirtyState(false);
                        return of(this.createDefaultProject(id));
                    }
                    return this.handleHttpError(err);
                })
            );
    }

    getStorageView(viewId: string): Observable<View> {
        return this.getStorageProject(true).pipe(
            map((prj: ProjectData) => prj?.hmi?.views?.find((v) => v.id === viewId) || prj?.hmi?.views?.[0] || null)
        );
    }

    setServerProject(prj: ProjectData): Observable<any> {
        const id = this.getActiveDeviceId();
        if (!id) {
            return of(prj);
        }
        const body = this.serializeForBackend(prj);
        return this.http
            .put<any>(`${this.endPointConfig}/api/device/${encodeURIComponent(id)}/hmi`, body, {
                headers: this.buildHeaders('write'),
                withCredentials: true
            })
            .pipe(
                tap(() => {
                    this.lastSavedHash = JSON.stringify(prj?.hmi || {});
                    this.setDirtyState(false);
                    this.postToParent('PROJECT_SAVED', {
                        deviceId: id,
                        savedAt: new Date().toISOString()
                    });
                }),
                catchError((err) => this.handleHttpError(err))
            );
    }

    setServerProjectData(_cmd: ProjectDataCmdType, _data: any, prj: ProjectData): Observable<any> {
        if (!prj) {
            return of(null);
        }
        return this.setServerProject(prj);
    }

    setDeviceValue(variable: Variable, options?: { fnc?: any[] }): void {
        const id = this.getActiveDeviceId();
        if (!id || !variable?.id) {
            return;
        }
        this.http
            .post(
                `${this.endPointConfig}/api/device/${encodeURIComponent(id)}/hmi/command`,
                {
                    id: variable.id,
                    v: variable.value,
                    fnc: options?.fnc || null
                },
                {
                    headers: this.buildHeaders('write'),
                    withCredentials: true
                }
            )
            .pipe(catchError((err) => this.handleHttpError(err)))
            .subscribe({ error: () => {} });
    }

    getDeviceValues(_query?: any): void {
        const id = this.getActiveDeviceId();
        if (!id || !this.onDeviceValues) {
            return;
        }
        if (this.pendingHmiValues.size > 0) {
            const pending = Array.from(this.pendingHmiValues.values());
            this.pendingHmiValues.clear();
            this.onDeviceValues(pending);
        }
        this.http
            .get<any>(`${this.endPointConfig}/api/device/${encodeURIComponent(id)}/hmi`, {
                headers: this.buildHeaders('read'),
                withCredentials: true
            })
            .subscribe({
                next: (raw) => {
                    const tags: HmiTagDescriptor[] = Array.isArray(raw?.tags) ? raw.tags : [];
                    const vars: Variable[] = [];
                    for (const t of tags) {
                        if (t?.id && t.value !== undefined && t.value !== null) {
                            const v = new Variable(String(t.id), null, null);
                            v.value = t.value;
                            v.timestamp = Date.now();
                            vars.push(v);
                        }
                    }
                    if (vars.length > 0) {
                        this.onDeviceValues?.(vars);
                    }
                },
                error: () => {}
            });
    }

    uploadFile(resource: any, _destination?: string): Observable<UploadFile> {
        const result = new UploadFile();
        result.location = typeof resource === 'string' ? resource : resource?.data || '';
        return of(result);
    }

    getDeviceSecurity(_id: string): Observable<any> {
        return of({});
    }

    setDeviceSecurity(_id: string, _value: string): Observable<any> {
        return of({});
    }

    getAlarmsValues(_alarmFilter?: AlarmsFilter): Observable<AlarmBaseType[]> {
        return of([]);
    }

    getAlarmsHistory(_query: AlarmQuery): Observable<AlarmBaseType[]> {
        return of([]);
    }

    setAlarmAck(_name: string): Observable<any> {
        return of({});
    }

    checkServer(): Observable<any> {
        return of({ secureEnabled: false });
    }

    getDaqValues(_query: DaqQuery): Observable<any> {
        return of({});
    }

    getSchedulerData(_id: string): Observable<any> {
        return of(null);
    }

    setSchedulerData(_id: string, _data: any): Observable<any> {
        return of({});
    }

    deleteSchedulerData(_id: string): Observable<any> {
        return of({});
    }

    heartbeat(_activity: boolean): Observable<any> {
        return of({ status: 'ok' });
    }

    downloadFile(_fileName: string, _type: CommanType): Observable<Blob> {
        return of(new Blob([]));
    }

    getRoles(): Observable<Role[]> {
        return of([]);
    }

    setRoles(_roles: Role[]): Observable<any> {
        return of({});
    }

    removeRoles(_roles: Role[]): Observable<any> {
        return of({});
    }

    getApiKeys(): Observable<ApiKey[]> {
        return of([]);
    }

    setApiKeys(_roles: ApiKey[]): Observable<any> {
        return of({});
    }

    removeApiKeys(_roles: ApiKey[]): Observable<any> {
        return of({});
    }

    getTagsValues(_query: string[], _sourceScriptName?: string): Observable<any> {
        return of([]);
    }

    runSysFunction(_functionName: string, _params?: any): Observable<any> {
        return of(null);
    }

    getReportsDir(_report: Report): Observable<string[]> {
        return of([]);
    }

    getReportsQuery(_query: ReportsQuery): Observable<ReportFile[]> {
        return of([]);
    }

    removeReportFile(_fileName: string): Observable<void> {
        return of(undefined);
    }

    buildReport(_report: Report): Observable<void> {
        return of(undefined);
    }
}
