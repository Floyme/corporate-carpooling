const { createApp, markRaw: vueMarkRaw } = Vue;
const raw = (value) => vueMarkRaw ? vueMarkRaw(value) : value;
console.log('Corporate Carpooling final loaded');

createApp({
  data() {
    return {
      token: sessionStorage.getItem('token') || '',
      me: null,
      role: 'passenger',
      tab: 'map',
      alert: { message: '', type: 'alert-info' },
      offices: [],
      trips: [],
      myTrips: [],
      myRequests: [],
      selectedTrip: null,
      filters: { office_id: 0 },
      authMode: 'login',
      loginForm: { identifier: '', password: '' },
      registerForm: { full_name: '', username: '', email: '', password: '' },
      tripForm: {
        office_id: 0,
        origin_address: '',
        origin_lat: null,
        origin_lon: null,
        departure_time: '',
        departure_day: 'today',
        departure_time_only: '',
        total_seats: 3,
      },
      requestForm: {
        pickup_address: '',
        pickup_lat: null,
        pickup_lon: null,
      },
      routePreview: { totalDistance: 0, totalMinutes: 0, pickupEta: 0, extraMinutes: 0, compatible: false, reason: '' },
      tripPreviews: {},
      tripPreviewLoading: false,
      pollTimer: null,
      mapApiKey: '',
      mapReady: false,
      map: null,
      currentRoute: null,
      officeMarkers: [],
      tripMarkers: [],
      pointMarkers: [],
      routeStopMarkers: [],
      hasFittedOffices: false,
      simulationSpeed: 6,
      maxExtraMinutes: 20,
      maxPickupEtaMinutes: 60,
      simulation: {
        running: false,
        progress: '',
        marker: null,
        timer: null,
        coords: [],
        index: 0,
        stops: [],
        pauseUntil: 0,
        pickupHideAt: 0,
        pausedStop: null,
      },
    };
  },
  computed: {
    activeDriverTrips() {
      return this.myTrips.filter(t => ['open', 'closed', 'started'].includes(t.status));
    },
    historyDriverTrips() {
      return this.myTrips.filter(t => ['completed', 'cancelled'].includes(t.status));
    },
    activePassengerRequests() {
      return this.myRequests.filter(r => r.trip && r.status === 'approved' && ['open', 'closed', 'started'].includes(r.trip.status));
    },
    pendingPassengerRequests() {
      return this.myRequests.filter(r => r.trip && r.status === 'pending' && r.trip.status === 'open');
    },
    passengerTripHistory() {
      return this.myRequests.filter(r => !this.activePassengerRequests.includes(r) && !this.pendingPassengerRequests.includes(r));
    },
    visibleTrips() {
      const base = this.trips.filter(trip => trip.status === 'open' && trip.available_seats > 0 && !this.isOwnTrip(trip));
      if (this.role !== 'passenger') return base;
      if (!this.hasPickupPoint()) return [];
      return base.filter(trip => {
        const existing = this.myRequestForTrip(trip.id);
        if (existing) return true;
        const preview = this.tripPreviews[trip.id];
        return preview && preview.compatible;
      }).sort((a, b) => this.tripSortScore(a, b));
    },
    passengerHasActiveTrip() {
      return this.activePassengerRequests.length > 0;
    },
    passengerHasPendingRequests() {
      return this.pendingPassengerRequests.length > 0;
    },
    driverHasActiveTrip() {
      return this.activeDriverTrips.length > 0;
    },
    canSwitchRole() {
      return !this.passengerHasActiveTrip && !this.passengerHasPendingRequests && !this.driverHasActiveTrip;
    },
  },
  async mounted() {
    localStorage.removeItem('token');
    this.setDefaultDepartureTime();
    await this.loadConfig();
    if (this.token) await this.loadMe();
    await this.loadOffices();
    if (this.me) {
      this.applyStoredRole();
      await this.refreshData();
      this.loadMap();
      this.startPolling();
    }
  },
  methods: {
    authHeaders() {
      return this.token ? { Authorization: `Bearer ${this.token}` } : {};
    },
    async loadConfig() {
      try {
        const config = await fetch('/api/config').then(r => r.json());
        this.mapApiKey = config.yandex_maps_api_key || '';
      } catch {
        this.mapApiKey = '';
      }
    },
    async api(path, options = {}) {
      const response = await fetch(path, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeaders(),
          ...(options.headers || {}),
        },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || 'Ошибка запроса');
      return data;
    },
    show(message, type = 'alert-success') {
      this.alert = { message, type };
      window.setTimeout(() => {
        if (this.alert.message === message) this.alert.message = '';
      }, 4500);
    },
    roleStorageKey() {
      return this.me ? `roleMode:user:${this.me.id}` : 'roleMode:guest';
    },
    applyStoredRole() {
      const saved = sessionStorage.getItem(this.roleStorageKey());
      if (saved === 'driver' || saved === 'passenger') this.role = saved;
      this.tab = this.role === 'driver' ? 'create' : 'map';
    },
    hasPickupPoint() {
      return Boolean(this.requestForm.pickup_address && this.requestForm.pickup_lat !== null && this.requestForm.pickup_lon !== null);
    },
    async refreshData() {
      if (!this.me) return;
      await this.loadTrips();
      await this.loadMyRequests();
      await this.loadMyTrips();
    },
    startPolling() {
      this.stopPolling();
      this.pollTimer = window.setInterval(() => {
        if (!this.me) return;
        this.refreshData();
      }, 2000);
    },
    stopPolling() {
      if (this.pollTimer) window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    },
    setRole(role) {
      if (this.role !== role && !this.canSwitchRole) {
        this.show('Нельзя менять режим, пока у тебя есть активная поездка или активная заявка', 'alert-warning');
        return;
      }
      this.role = role;
      sessionStorage.setItem(this.roleStorageKey(), role);
      this.cancelRequestSelection();
      if (role === 'driver') {
        this.tab = 'create';
        this.loadMyTrips();
      } else {
        this.tab = 'map';
        this.loadTrips();
        this.loadMyRequests();
      }
      this.drawTripMarkers();
    },
    isOwnTrip(trip) {
      return this.me && trip.driver && trip.driver.id === this.me.id;
    },
    canJoinTrip(trip) {
      return this.role === 'passenger' && !this.isOwnTrip(trip) && trip.available_seats > 0 && trip.status === 'open';
    },
    canCancelRequest(req) {
      return req && (req.status === 'pending' || req.status === 'approved') && (!req.trip || req.trip.status === 'open');
    },
    approvedRequests(trip) {
      return (trip.requests || []).filter(req => req.status === 'approved');
    },
    myRequestForTrip(tripId) {
      return this.myRequests.find(req => req.trip_id === tripId || (req.trip && req.trip.id === tripId));
    },
    requestButtonText(status) {
      if (status === 'approved') return 'Принят';
      if (status === 'declined') return 'Отклонена';
      if (status === 'cancelled') return 'Отменена';
      return 'Ожидание';
    },
    requestButtonClass(status) {
      if (status === 'approved') return 'btn-success';
      if (status === 'declined') return 'btn-outline-danger';
      if (status === 'cancelled') return 'btn-outline-secondary';
      return 'btn-warning';
    },
    requestStatusTextClass(status) {
      if (status === 'approved') return 'text-success fw-semibold';
      if (status === 'declined') return 'text-danger fw-semibold';
      if (status === 'cancelled') return 'text-muted fw-semibold';
      return 'text-warning fw-semibold';
    },
    passengerRequestText(req) {
      if (req.trip && req.trip.status === 'started') return 'В пути';
      if (req.trip && req.trip.status === 'completed') return 'Завершена';
      if (req.trip && req.trip.status === 'closed' && req.status === 'approved') return 'Принят';
      if (req.trip && req.trip.status !== 'open') return 'Поездка закрыта';
      return this.requestButtonText(req.status);
    },
    passengerRequestBadgeClass(req) {
      if (req.trip && req.trip.status === 'started') return 'text-bg-primary';
      if (req.trip && req.trip.status === 'completed') return 'text-bg-secondary';
      if (req.trip && req.trip.status === 'closed' && req.status === 'approved') return 'text-bg-success';
      if (req.trip && req.trip.status !== 'open') return 'text-bg-secondary';
      return this.statusClass(req.status);
    },
    statusClass(status) {
      if (status === 'approved') return 'text-bg-success';
      if (status === 'declined') return 'text-bg-danger';
      if (status === 'cancelled') return 'text-bg-secondary';
      return 'text-bg-warning';
    },
    pad2(value) {
      return String(value).padStart(2, '0');
    },
    localDateKey(date) {
      return `${date.getFullYear()}-${this.pad2(date.getMonth() + 1)}-${this.pad2(date.getDate())}`;
    },
    localTimeValue(date) {
      return `${this.pad2(date.getHours())}:${this.pad2(date.getMinutes())}`;
    },
    setDefaultDepartureTime(minutesFromNow = 15) {
      const now = new Date();
      const d = new Date(now.getTime() + minutesFromNow * 60 * 1000);
      d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5, 0, 0);
      const tomorrowDate = new Date(now);
      tomorrowDate.setDate(tomorrowDate.getDate() + 1);
      const target = this.localDateKey(d);
      this.tripForm.departure_day = target === this.localDateKey(tomorrowDate) ? 'tomorrow' : 'today';
      this.tripForm.departure_time_only = this.localTimeValue(d);
      this.syncDepartureDateTime();
    },
    syncDepartureDateTime() {
      const base = new Date();
      if (this.tripForm.departure_day === 'tomorrow') base.setDate(base.getDate() + 1);
      const [hours, minutes] = (this.tripForm.departure_time_only || '09:00').split(':').map(Number);
      base.setHours(hours || 0, minutes || 0, 0, 0);
      this.tripForm.departure_time = `${this.localDateKey(base)}T${this.localTimeValue(base)}`;
    },
    quickDeparture(minutesFromNow) {
      this.setDefaultDepartureTime(minutesFromNow);
    },
    async register() {
      try {
        const data = await this.api('/api/register', { method: 'POST', body: JSON.stringify(this.registerForm) });
        this.token = data.token;
        sessionStorage.setItem('token', this.token);
        this.me = data.user;
        this.applyStoredRole();
        await this.loadOffices();
        await this.refreshData();
        await this.loadConfig();
        this.loadMap();
        this.startPolling();
        this.show('Аккаунт создан');
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async login() {
      try {
        const data = await this.api('/api/login', { method: 'POST', body: JSON.stringify(this.loginForm) });
        this.token = data.token;
        sessionStorage.setItem('token', this.token);
        this.me = data.user;
        this.applyStoredRole();
        await this.loadOffices();
        await this.refreshData();
        await this.loadConfig();
        this.loadMap();
        this.startPolling();
        this.show('Вход выполнен');
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    logout() {
      this.stopPolling();
      this.stopSimulation();
      this.token = '';
      this.me = null;
      sessionStorage.removeItem('token');
      localStorage.removeItem('token');
      this.show('Ты вышел из системы', 'alert-info');
    },
    async loadMe() {
      try { this.me = await this.api('/api/me'); }
      catch { this.logout(); }
    },
    async loadOffices() {
      this.offices = await fetch('/api/offices').then(r => r.json());
      if (!this.tripForm.office_id && this.offices.length) this.tripForm.office_id = this.offices[0].id;
      this.drawOffices();
    },
    async loadTrips() {
      if (!this.me) return;
      const q = this.filters.office_id ? `?office_id=${this.filters.office_id}` : '';
      this.trips = await this.api(`/api/trips${q}`);
      this.drawOffices();
      this.drawTripMarkers();
      if (this.role === 'passenger' && this.hasPickupPoint()) await this.computeTripPreviews();
    },
    async loadMyTrips() {
      if (this.me) this.myTrips = await this.api('/api/my-trips');
    },
    async loadMyRequests() {
      if (!this.me) return;
      const oldStatuses = new Map(this.myRequests.map(req => [req.id, `${req.status}:${req.trip ? req.trip.status : ''}`]));
      this.myRequests = await this.api('/api/my-requests');
      const changed = this.myRequests.find(req => {
        const current = `${req.status}:${req.trip ? req.trip.status : ''}`;
        return oldStatuses.has(req.id) && oldStatuses.get(req.id) !== current;
      });
      if (changed) {
        this.show(`Статус заявки обновлён: ${this.passengerRequestText(changed)}`, 'alert-info');
        if (this.role === 'passenger' && this.tab === 'map') {
          if (changed.trip && changed.trip.status === 'started' && changed.status === 'approved') {
            window.setTimeout(() => this.startTripSimulation(changed.trip), 150);
          } else if (this.currentRoute && this.activePassengerRequests.length) {
            window.setTimeout(() => this.showPassengerRequestRoute(this.activePassengerRequests[0]), 100);
          }
        }
      }
    },
    refreshAfterTab() {
      this.cancelRequestSelection();
      this.drawOffices();
      this.drawTripMarkers();
      if (this.tab === 'map') this.refreshPassengerTrips();
      if (this.tab === 'driver' || this.tab === 'create') this.loadMyTrips();
      if (this.tab === 'passenger' || this.tab === 'map') this.loadMyRequests();
    },
    async createTrip() {
      try {
        if (this.role !== 'driver') throw new Error('Переключись в режим водителя, чтобы создать поездку');
        if (!this.tripForm.office_id) throw new Error('Выбери офис');
        this.syncDepartureDateTime();
        await this.ensureOriginCoordinates();
        const office = this.offices.find(o => o.id === this.tripForm.office_id);
        const payload = { ...this.tripForm };
        if (office) {
          const estimate = await this.calculateRouteEstimate([[payload.origin_lat, payload.origin_lon], [office.lat, office.lon]]);
          if (estimate) {
            payload.distance_km = estimate.distance_km;
            payload.estimated_minutes = estimate.estimated_minutes;
          }
        }
        const data = await this.api('/api/trips', { method: 'POST', body: JSON.stringify(payload) });
        this.show(`Поездка создана: ${data.office.name}`);
        await this.loadMyTrips();
        await this.loadTrips();
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async selectTripForRequest(trip) {
      return this.sendRideRequestForTrip(trip);
    },
    cancelRequestSelection() {
      this.selectedTrip = null;
      this.routePreview = { totalDistance: 0, totalMinutes: 0, pickupEta: 0, extraMinutes: 0, compatible: false, reason: '' };
    },
    clearPassengerPickup() {
      this.selectedTrip = null;
      this.requestForm.pickup_address = '';
      this.requestForm.pickup_lat = null;
      this.requestForm.pickup_lon = null;
      this.tripPreviews = {};
      this.routePreview = { totalDistance: 0, totalMinutes: 0, pickupEta: 0, extraMinutes: 0, compatible: false, reason: '' };
      this.clearPointMarkers();
      this.clearRouteStopMarkers();
      this.removeCurrentRoute();
    },
    async refreshPassengerTrips() {
      await this.loadTrips();
      if (this.hasPickupPoint()) await this.computeTripPreviews();
    },
    async sendRideRequestForTrip(trip) {
      try {
        if (this.role !== 'passenger') throw new Error('Заявку можно отправить только в режиме пассажира');
        if (!trip) throw new Error('Выбери поездку');
        if (!this.hasPickupPoint()) throw new Error('Сначала выбери точку посадки на карте');
        const existing = this.myRequestForTrip(trip.id);
        if (existing && existing.status !== 'cancelled') {
          this.show(`Заявка уже есть: ${this.requestButtonText(existing.status)}`, 'alert-info');
          return;
        }
        const preview = this.tripPreviews[trip.id] || await this.calculateTripPreview(trip);
        if (!preview || !preview.compatible) throw new Error(preview && preview.reason ? preview.reason : 'Эта точка посадки не подходит для выбранной поездки');
        const payload = {
          pickup_address: this.requestForm.pickup_address,
          pickup_lat: this.requestForm.pickup_lat,
          pickup_lon: this.requestForm.pickup_lon,
          extra_minutes: preview.extraMinutes,
          route_distance_km: preview.totalDistance,
          route_estimated_minutes: preview.totalMinutes,
          pickup_eta_minutes: preview.pickupEta,
        };
        await this.api(`/api/trips/${trip.id}/requests`, { method: 'POST', body: JSON.stringify(payload) });
        this.show('Заявка отправлена водителю');
        await this.loadMyRequests();
        await this.loadTrips();
        await this.computeTripPreviews();
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async sendRideRequest() {
      if (!this.selectedTrip) return;
      return this.sendRideRequestForTrip(this.selectedTrip);
    },
    async decideRequest(id, status) {
      try {
        await this.api(`/api/requests/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
        await this.loadMyTrips();
        await this.loadMe();
        await this.loadTrips();
        this.show(status === 'approved' ? 'Заявка принята' : 'Заявка отклонена');
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async cancelRideRequest(id) {
      try {
        await this.api(`/api/requests/${id}/cancel`, { method: 'POST' });
        this.show('Заявка отменена', 'alert-info');
        await this.loadMyRequests();
        await this.loadTrips();
        if (this.role === 'driver') await this.loadMyTrips();
        if (this.role === 'passenger' && this.hasPickupPoint()) await this.computeTripPreviews();
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async closeTrip(id) {
      try {
        await this.api(`/api/trips/${id}/close`, { method: 'POST' });
        await this.loadMyTrips();
        await this.loadTrips();
        this.show('Поездка закрыта');
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async startTrip(id) {
      try {
        await this.api(`/api/trips/${id}/start`, { method: 'POST' });
        await this.loadMyTrips();
        await this.loadTrips();
        this.show('Поездка запущена', 'alert-info');
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    async completeTrip(id) {
      try {
        const trip = await this.api(`/api/trips/${id}/complete`, { method: 'POST' });
        await this.loadMe();
        await this.loadMyTrips();
        await this.loadTrips();
        this.show(`Поездка завершена, начислено бонусов: ${trip.bonus_points_awarded || 0}`);
      } catch (e) { this.show(e.message, 'alert-danger'); }
    },
    tripSortScore(a, b) {
      const previewA = this.tripPreviews[a.id] || {};
      const previewB = this.tripPreviews[b.id] || {};
      const etaA = Number(previewA.pickupEta ?? 9999);
      const etaB = Number(previewB.pickupEta ?? 9999);
      if (Math.abs(etaA - etaB) > 3) return etaA - etaB;

      const fillA = Number(a.total_seats || 1) > 0 ? Number(a.booked_seats || 0) / Number(a.total_seats || 1) : 0;
      const fillB = Number(b.total_seats || 1) > 0 ? Number(b.booked_seats || 0) / Number(b.total_seats || 1) : 0;
      if (Math.abs(fillA - fillB) > 0.01) return fillB - fillA;

      const freeA = Number(a.available_seats ?? 9999);
      const freeB = Number(b.available_seats ?? 9999);
      if (freeA !== freeB) return freeA - freeB;

      const capacityA = Number(a.total_seats ?? 9999);
      const capacityB = Number(b.total_seats ?? 9999);
      if (capacityA !== capacityB) return capacityA - capacityB;

      return new Date(a.departure_time) - new Date(b.departure_time);
    },
    passengerCount(trip) {
      return this.approvedRequests(trip).length;
    },
    occupancyText(trip) {
      return `${this.passengerCount(trip)} из ${trip.total_seats}`;
    },
    freeSeatsText(trip) {
      return `${trip.available_seats} из ${trip.total_seats}`;
    },
    bonusBaseForRequest(req) {
      return 50 + Math.max(0, Number(req.extra_minutes || 0)) * 25;
    },
    bonusMultiplier(count) {
      if (count <= 0) return 0;
      return 1 + Math.max(0, count - 1) * 0.5;
    },
    bonusDetailsForRequests(requests) {
      const approved = (requests || []).filter(req => req.status === 'approved');
      const base = approved.reduce((sum, req) => sum + this.bonusBaseForRequest(req), 0);
      const multiplier = this.bonusMultiplier(approved.length);
      const parts = approved.map(req => `50 + 25×${Math.max(0, Number(req.extra_minutes || 0))}`);
      const formula = parts.length <= 1 ? (parts[0] || '0') : `(${parts.join(' + ')})`;
      return { count: approved.length, base, multiplier, formula, total: Math.round(base * multiplier) };
    },
    bonusDetailsForTrip(trip) {
      return this.bonusDetailsForRequests(trip.requests || []);
    },
    bonusDetailsWithRequest(trip, req) {
      const current = (trip.requests || []).filter(item => item.status === 'approved');
      const exists = current.some(item => item.id === req.id);
      return this.bonusDetailsForRequests(exists ? current : [...current, { ...req, status: 'approved' }]);
    },
    bonusSummary(details) {
      if (!details || details.count <= 0) return '0 бонусов';
      const multiplierText = details.multiplier === 1 ? '' : ` × ${details.multiplier}`;
      return `${details.formula}${multiplierText} = ${details.total} бонусов`;
    },
    bonusFormulaText() {
      return 'за пассажира начисляется 50 бонусов + 25 бонусов за каждую дополнительную минуту маршрута; общий бонус умножается на коэффициент количества пассажиров';
    },
    tripStatusText(status) {
      if (status === 'open') return 'открыта';
      if (status === 'closed') return 'мест нет';
      if (status === 'started') return 'в пути';
      if (status === 'completed') return 'завершена';
      if (status === 'cancelled') return 'закрыта';
      return status;
    },
    formatDate(value) {
      const date = new Date(value);
      const now = new Date();
      const today = this.localDateKey(now);
      const tomorrowDate = new Date(now);
      tomorrowDate.setDate(tomorrowDate.getDate() + 1);
      const dayKey = this.localDateKey(date);
      const time = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      if (dayKey === today) return `сегодня, ${time}`;
      if (dayKey === this.localDateKey(tomorrowDate)) return `завтра, ${time}`;
      return `${date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}, ${time}`;
    },
    timeAfterDeparture(value, minutes) {
      const date = new Date(value);
      date.setMinutes(date.getMinutes() + Number(minutes || 0));
      return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    },
    pickupFactText(req) {
      return this.timeAfterDeparture(req.trip.departure_time, req.pickup_eta_minutes || 0);
    },
    arrivalFactText(req) {
      return this.timeAfterDeparture(req.trip.departure_time, req.trip.estimated_minutes || 0);
    },
    pickupTimeForTrip(trip, req) {
      return this.timeAfterDeparture(trip.departure_time, req.pickup_eta_minutes || 0);
    },
    arrivalTimeForTrip(trip) {
      return this.timeAfterDeparture(trip.departure_time, trip.estimated_minutes || 0);
    },
    sortedRequestsForTrip(trip) {
      const statusWeight = { pending: 0, approved: 1, declined: 2, cancelled: 3 };
      return (trip.requests || []).slice().sort((a, b) => {
        const etaA = Number(a.pickup_eta_minutes || 9999);
        const etaB = Number(b.pickup_eta_minutes || 9999);
        if (etaA !== etaB) return etaA - etaB;
        return (statusWeight[a.status] ?? 9) - (statusWeight[b.status] ?? 9);
      });
    },
    destroyMap() {
      this.stopSimulation();
      if (this.map) {
        this.map.destroy();
        this.map = null;
      }
      this.mapReady = false;
      this.currentRoute = null;
      this.officeMarkers = [];
      this.tripMarkers = [];
      this.pointMarkers = [];
      this.routeStopMarkers = [];
      this.hasFittedOffices = false;
      const mapElement = document.getElementById('map');
      if (mapElement) mapElement.innerHTML = '';
    },
    loadMap(force = false) {
      if (window.ymaps) {
        window.ymaps.ready(() => this.initMap());
        return;
      }
      const existing = document.querySelector('script[data-yandex-map]');
      if (existing && !force) return;
      if (existing && force) existing.remove();
      const script = document.createElement('script');
      const keyPart = this.mapApiKey ? `apikey=${encodeURIComponent(this.mapApiKey)}&` : '';
      script.src = `https://api-maps.yandex.ru/2.1/?${keyPart}lang=ru_RU`;
      script.async = true;
      script.dataset.yandexMap = 'true';
      script.onload = () => window.ymaps.ready(() => this.initMap());
      script.onerror = () => this.show('Не удалось загрузить Yandex Maps API', 'alert-warning');
      document.head.appendChild(script);
    },
    initMap() {
      if (this.map) return;
      this.mapReady = true;
      const mapElement = document.getElementById('map');
      if (mapElement) mapElement.innerHTML = '';
      this.map = raw(new window.ymaps.Map('map', {
        center: [59.9343, 30.3351],
        zoom: 11,
        controls: ['zoomControl'],
      }, {
        suppressMapOpenBlock: true,
        yandexMapDisablePoiInteractivity: true,
      }));
      this.map.behaviors.enable(['drag', 'scrollZoom', 'dblClickZoom', 'multiTouch']);
      this.map.events.add('click', async (e) => {
        const coords = e.get('coords');
        if (this.role === 'driver') {
          if (this.driverHasActiveTrip) {
            this.show('У тебя уже есть активная поездка. Сначала заверши или закрой её.', 'alert-warning');
            return;
          }
          this.setDriverOrigin(coords, this.pointLabel('origin'));
          this.drawPoint(coords, 'Старт водителя');
          const office = this.offices.find(o => o.id === this.tripForm.office_id);
          if (office) this.showRouteByPoints([[coords[0], coords[1]], [office.lat, office.lon]], { fitRoute: false });
          return;
        }
        if (this.role === 'passenger') {
          if (this.passengerHasActiveTrip) {
            this.show('У тебя уже есть активная поездка или заявка. Сначала дождись её завершения или отмени заявку.', 'alert-warning');
            return;
          }
          this.setPassengerPickup(coords, this.pointLabel('pickup'));
          this.cancelRequestSelection();
          this.removeCurrentRoute();
          this.clearRouteStopMarkers();
          this.drawPoint(coords, 'Точка посадки пассажира', 'islands#orangeIcon');
          await this.refreshPassengerTrips();
          this.show('Точка посадки выбрана. Список подходящих поездок обновлён.', 'alert-info');
          return;
        }
        this.show('Выбери режим и действие справа от карты', 'alert-info');
      });
      this.drawOffices();
      this.drawTripMarkers();
      this.fitOfficesToMap();
    },
    normalizeAddress(address) {
      if (!address) return '';
      return String(address)
        .replace(/, Россия$/i, '')
        .replace(/, Санкт-Петербург$/i, '')
        .replace(/^Россия,\s*/i, '')
        .trim();
    },
    pointLabel(kind) {
      return kind === 'pickup' ? 'Точка посадки' : 'Точка отправления';
    },
    async geocode(coords) {
      const lat = Number(coords[0]);
      const lon = Number(coords[1]);

      if (window.ymaps && window.ymaps.geocode) {
        try {
          const result = await window.ymaps.geocode([lat, lon], { results: 1 });
          const first = result.geoObjects.get(0);
          const address = first ? this.normalizeAddress(first.getAddressLine()) : '';
          if (address) return address;
        } catch (e) {
          console.warn('Yandex reverse geocoding failed', e);
        }
      }

      try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&accept-language=ru&zoom=18&addressdetails=1`;
        const response = await fetch(url);
        if (!response.ok) throw new Error('reverse geocoding http error');
        const data = await response.json();
        return this.normalizeAddress(data.display_name || '');
      } catch (e) {
        console.warn('OSM reverse geocoding failed', e);
        return '';
      }
    },
    setDriverOrigin(coords, address = '') {
      this.tripForm.origin_lat = Number(coords[0].toFixed(6));
      this.tripForm.origin_lon = Number(coords[1].toFixed(6));
      this.tripForm.origin_address = this.normalizeAddress(address) || this.pointLabel('origin');
    },
    setPassengerPickup(coords, address = '') {
      this.requestForm.pickup_lat = Number(coords[0].toFixed(6));
      this.requestForm.pickup_lon = Number(coords[1].toFixed(6));
      this.requestForm.pickup_address = this.normalizeAddress(address) || this.pointLabel('pickup');
    },
    async ensureOriginCoordinates() {
      if (this.tripForm.origin_lat === null || this.tripForm.origin_lon === null) {
        throw new Error('Выбери точку отправления на карте');
      }
      if (!this.tripForm.origin_address || !this.tripForm.origin_address.trim()) {
        this.tripForm.origin_address = this.pointLabel('origin');
      }
    },
    drawOffices() {
      if (!this.map || !window.ymaps) return;
      this.officeMarkers.forEach(m => this.map.geoObjects.remove(m));
      this.officeMarkers = [];
      this.offices.forEach(office => {
        const marker = raw(new window.ymaps.Placemark([Number(office.lat), Number(office.lon)], {
          iconCaption: office.name,
          hintContent: office.name,
          balloonContentHeader: office.name,
          balloonContentBody: office.address,
        }, {
          preset: 'islands#blueDotIconWithCaption',
          openBalloonOnClick: true,
        }));
        marker.events.add('click', () => {
          this.tripForm.office_id = office.id;
          this.filters.office_id = office.id;
          this.show(`Выбран офис: ${office.name}`, 'alert-info');
        });
        this.map.geoObjects.add(marker);
        this.officeMarkers.push(marker);
      });
    },
    drawTripMarkers() {
      if (!this.map || !window.ymaps) return;
      this.tripMarkers.forEach(m => this.map.geoObjects.remove(m));
      this.tripMarkers = [];
      if (this.role === 'passenger' && !this.hasPickupPoint() && !this.passengerHasActiveTrip) return;
      this.trips.forEach(trip => {
        const marker = raw(new window.ymaps.Placemark([trip.origin_lat, trip.origin_lon], {
          iconContent: '🚗',
          balloonContentHeader: `Поездка в ${trip.office.name}`,
          balloonContentBody: `${trip.origin_address}<br>Выезд: ${this.formatDate(trip.departure_time)}<br>Свободно: ${trip.available_seats} из ${trip.total_seats}`,
          hintContent: `Старт поездки: ${trip.office.name}`,
        }, { preset: 'islands#greenStretchyIcon' }));
        marker.events.add('click', () => this.showTripRoute(trip));
        this.map.geoObjects.add(marker);
        this.tripMarkers.push(marker);
      });
    },
    fitOfficesToMap() {
      if (!this.map || this.hasFittedOffices || this.offices.length === 0) return;
      const lats = this.offices.map(o => Number(o.lat));
      const lons = this.offices.map(o => Number(o.lon));
      this.map.setBounds([[Math.min(...lats), Math.min(...lons)], [Math.max(...lats), Math.max(...lons)]], { checkZoomRange: true, zoomMargin: [90, 90, 90, 90] });
      this.hasFittedOffices = true;
    },
    clearPointMarkers() {
      if (this.map) this.pointMarkers.forEach(m => this.map.geoObjects.remove(m));
      this.pointMarkers = [];
    },
    clearRouteStopMarkers() {
      if (this.map) this.routeStopMarkers.forEach(m => this.map.geoObjects.remove(m));
      this.routeStopMarkers = [];
    },
    drawPoint(coords, title, preset = 'islands#redIcon') {
      if (!this.map || !window.ymaps) return;
      this.clearPointMarkers();
      const marker = raw(new window.ymaps.Placemark(coords, { hintContent: title, balloonContent: title }, { preset }));
      this.map.geoObjects.add(marker);
      this.pointMarkers.push(marker);
    },
    passengerMarkerPreset(index, stop) {
      if (stop && stop.preset) return stop.preset;
      const presets = [
        'islands#violetStretchyIcon',
        'islands#orangeStretchyIcon',
        'islands#darkGreenStretchyIcon',
        'islands#pinkStretchyIcon',
        'islands#darkBlueStretchyIcon',
        'islands#nightStretchyIcon',
      ];
      return presets[index % presets.length];
    },
    drawStopMarkers(stops) {
      if (!this.map || !window.ymaps) return;
      this.clearRouteStopMarkers();
      if (stops && stops.length) this.clearPointMarkers();
      stops.forEach((stop, index) => {
        const marker = raw(new window.ymaps.Placemark(stop.coords, {
          iconContent: stop.icon || '🧍',
          hintContent: stop.title,
          balloonContent: stop.title,
        }, {
          preset: this.passengerMarkerPreset(index, stop),
        }));
        this.map.geoObjects.add(marker);
        this.routeStopMarkers.push(marker);
      });
    },
    focusOffice(id) {
      const office = this.offices.find(o => o.id === id);
      if (this.map && office) {
        this.map.setCenter([office.lat, office.lon], 12);
        if (this.tripForm.origin_lat !== null && this.tripForm.origin_lon !== null) this.showRouteByPoints([[this.tripForm.origin_lat, this.tripForm.origin_lon], [office.lat, office.lon]], { fitRoute: false });
      }
    },
    orderedStopsFrom(origin, rawStops) {
      const remaining = rawStops.slice();
      const ordered = [];
      let current = origin;
      while (remaining.length) {
        let bestIndex = 0;
        let bestDistance = Infinity;
        remaining.forEach((stop, idx) => {
          const distance = this.haversineKm(current[0], current[1], stop.coords[0], stop.coords[1]);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestIndex = idx;
          }
        });
        const [next] = remaining.splice(bestIndex, 1);
        ordered.push(next);
        current = next.coords;
      }
      return ordered;
    },
    routePointsForTrip(trip, extraPickup = null) {
      const origin = [Number(trip.origin_lat), Number(trip.origin_lon)];
      const office = [Number(trip.office.lat), Number(trip.office.lon)];
      const rawStops = this.approvedRequests(trip).map(req => ({
        id: `req-${req.id}`,
        coords: [Number(req.pickup_lat), Number(req.pickup_lon)],
        title: `${req.passenger.full_name}: ${req.pickup_address}`,
        icon: '🧍',
        type: 'approved',
      }));
      if (extraPickup) {
        rawStops.push({
          id: 'candidate-pickup',
          coords: [Number(extraPickup.pickup_lat), Number(extraPickup.pickup_lon)],
          title: `Твоя посадка: ${extraPickup.pickup_address}`,
          icon: '🧍',
          color: '#f39c12',
          type: 'candidate',
        });
      }
      const stops = this.orderedStopsFrom(origin, rawStops);
      const points = [origin, ...stops.map(stop => stop.coords), office];
      const candidateIndex = stops.findIndex(stop => stop.type === 'candidate');
      const pickupPointIndex = candidateIndex >= 0 ? candidateIndex + 1 : null;
      return { points, stops, pickupPointIndex };
    },
    async routeEstimateForTrip(trip) {
      const { points } = this.routePointsForTrip(trip);
      const route = await this.fetchRoute(points);
      if (route) return route.estimate;
      return this.approxMultiPointEstimate(points);
    },
    async calculateTripPreview(trip) {
      if (!this.hasPickupPoint()) return null;
      const extraPickup = {
        pickup_lat: this.requestForm.pickup_lat,
        pickup_lon: this.requestForm.pickup_lon,
        pickup_address: this.requestForm.pickup_address,
      };
      const baseEstimate = await this.routeEstimateForTrip(trip);
      const { points, pickupPointIndex } = this.routePointsForTrip(trip, extraPickup);
      const route = await this.fetchRoute(points);
      const estimate = route ? route.estimate : this.approxMultiPointEstimate(points);
      const pickupEta = route ? this.minutesToPoint(route, pickupPointIndex) : this.approxPickupEta(points, pickupPointIndex);
      const extraMinutes = Math.max(0, estimate.estimated_minutes - baseEstimate.estimated_minutes);
      let compatible = true;
      let reason = '';
      if (pickupEta > this.maxPickupEtaMinutes) {
        compatible = false;
        reason = `Водителю слишком далеко до точки посадки: около ${pickupEta} мин.`;
      } else if (extraMinutes > this.maxExtraMinutes) {
        compatible = false;
        reason = `Точка посадки увеличивает поездку на ${extraMinutes} мин., максимум ${this.maxExtraMinutes} мин.`;
      }
      return {
        totalDistance: estimate.distance_km,
        totalMinutes: estimate.estimated_minutes,
        pickupEta,
        extraMinutes,
        compatible,
        reason,
      };
    },
    async computeTripPreviews() {
      if (!this.hasPickupPoint()) {
        this.tripPreviews = {};
        return;
      }
      this.tripPreviewLoading = true;
      const previews = {};
      try {
        for (const trip of this.trips) {
          if (this.isOwnTrip(trip) || trip.status !== 'open' || trip.available_seats <= 0 || this.myRequestForTrip(trip.id)) continue;
          const preview = await this.calculateTripPreview(trip);
          if (preview) previews[trip.id] = preview;
        }
        this.tripPreviews = previews;
      } finally {
        this.tripPreviewLoading = false;
      }
    },
    async showTripRoute(trip) {
      const existing = this.myRequestForTrip(trip.id);
      if (this.role === 'passenger' && existing) {
        await this.showPassengerRequestRoute(existing);
        return;
      }
      if (this.role === 'passenger' && this.hasPickupPoint()) {
        const extraPickup = {
          pickup_lat: this.requestForm.pickup_lat,
          pickup_lon: this.requestForm.pickup_lon,
          pickup_address: this.requestForm.pickup_address,
        };
        const { points, stops } = this.routePointsForTrip(trip, extraPickup);
        const route = await this.showRouteByPoints(points, { fitRoute: true, stops, message: false });
        const preview = this.tripPreviews[trip.id] || await this.calculateTripPreview(trip);
        if (preview) this.show(`Маршрут с вашей посадкой: ≈ ${preview.totalDistance} км, ${preview.totalMinutes} мин., доп. время +${preview.extraMinutes} мин.`, 'alert-info');
        else if (route) this.show(`Маршрут: ≈ ${route.estimate.distance_km} км, ${route.estimate.estimated_minutes} мин.`, 'alert-info');
        return;
      }
      const { points, stops } = this.routePointsForTrip(trip);
      await this.showRouteByPoints(points, { fitRoute: true, stops, message: true });
    },
    async showDriverRequestRoute(trip, req) {
      const extraPickup = { pickup_lat: req.pickup_lat, pickup_lon: req.pickup_lon, pickup_address: req.pickup_address };
      const { points, stops } = this.routePointsForTrip(trip, extraPickup);
      await this.showRouteByPoints(points, { fitRoute: true, stops, message: false });
      this.show(`Маршрут с заявкой: ≈ ${req.route_distance_km || '—'} км, ${req.route_estimated_minutes || '—'} мин., доп. время +${req.extra_minutes || 0} мин.`, 'alert-info');
    },
    async showPassengerRequestRoute(req) {
      const includeAsCandidate = req.status !== 'approved';
      const extraPickup = includeAsCandidate ? { pickup_lat: req.pickup_lat, pickup_lon: req.pickup_lon, pickup_address: req.pickup_address } : null;
      const { points, stops, pickupPointIndex } = this.routePointsForTrip(req.trip, extraPickup);
      const route = await this.showRouteByPoints(points, { fitRoute: true, stops, message: true });
      const eta = req.pickup_eta_minutes || (route && pickupPointIndex ? this.minutesToPoint(route, pickupPointIndex) : 0);
      if (eta) this.show(`Маршрут показан. Водитель будет у точки посадки примерно через ${eta} мин. после старта`, 'alert-info');
    },
    async showPassengerPreview(trip) {
      const preview = await this.calculateTripPreview(trip);
      if (!preview) return;
      this.routePreview = preview;
      const extraPickup = {
        pickup_lat: this.requestForm.pickup_lat,
        pickup_lon: this.requestForm.pickup_lon,
        pickup_address: this.requestForm.pickup_address,
      };
      const { points, stops } = this.routePointsForTrip(trip, extraPickup);
      await this.showRouteByPoints(points, { fitRoute: true, stops, message: false });
      if (!preview.compatible) this.show(preview.reason, 'alert-warning');
    },
    async showRouteByPoints(points, options = {}) {
      if (!this.map || !window.ymaps) {
        this.show('Карта пока не загружена', 'alert-warning');
        return null;
      }
      this.removeCurrentRoute();
      const route = await this.fetchRoute(points);
      if (route) {
        this.drawRouteLine(route.coords, route.estimate, options.fitRoute !== false);
        this.drawStopMarkers(options.stops || []);
        if (options.message) this.show(`Маршрут: ≈ ${route.estimate.distance_km} км, ${route.estimate.estimated_minutes} мин.`, 'alert-info');
        return route;
      }
      const estimate = this.approxMultiPointEstimate(points);
      this.drawRouteLine(points, estimate, options.fitRoute !== false, true);
      this.drawStopMarkers(options.stops || []);
      if (options.message) this.show(`Показана примерная линия: ≈ ${estimate.distance_km} км, ${estimate.estimated_minutes} мин.`, 'alert-warning');
      return { coords: points, estimate, legs: [] };
    },
    removeCurrentRoute() {
      if (this.currentRoute && this.map) {
        try { this.map.geoObjects.remove(this.currentRoute); } catch {}
      }
      this.currentRoute = null;
    },
    async calculateRouteEstimate(points) {
      const route = await this.fetchRoute(points);
      return route ? route.estimate : null;
    },
    async fetchRoute(points) {
      try {
        if (!points || points.length < 2) return null;
        const coordsText = points.map(p => `${Number(p[1]).toFixed(6)},${Number(p[0]).toFixed(6)}`).join(';');
        const url = `https://router.project-osrm.org/route/v1/driving/${coordsText}?overview=full&geometries=geojson&alternatives=false&steps=false`;
        const response = await fetch(url);
        if (!response.ok) throw new Error('routing http error');
        const data = await response.json();
        const route = data.routes && data.routes[0];
        if (!route || !route.geometry || !Array.isArray(route.geometry.coordinates)) throw new Error('route not found');
        const coords = route.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
        const legs = (route.legs || []).map(leg => {
          const distanceKm = Number((leg.distance / 1000).toFixed(1));
          const rawMinutes = Math.max(1, Math.round(leg.duration / 60));
          return {
            distance_km: distanceKm,
            raw_minutes: rawMinutes,
            estimated_minutes: this.adjustUrbanDrivingMinutes(distanceKm, rawMinutes),
          };
        });
        const distanceKm = Number((route.distance / 1000).toFixed(1));
        const rawMinutes = Math.max(1, Math.round(route.duration / 60));
        const estimatedMinutes = legs.length ? legs.reduce((sum, leg) => sum + leg.estimated_minutes, 0) : this.adjustUrbanDrivingMinutes(distanceKm, rawMinutes);
        return { coords, legs, estimate: { distance_km: distanceKm, estimated_minutes: estimatedMinutes } };
      } catch (e) {
        console.warn('Routing failed', e);
        return null;
      }
    },
    minutesToPoint(route, pointIndex) {
      if (!route || !route.legs || !pointIndex) return 0;
      return route.legs.slice(0, pointIndex).reduce((sum, leg) => sum + leg.estimated_minutes, 0);
    },
    adjustUrbanDrivingMinutes(distanceKm, rawMinutes) {
      const cityCorrected = Math.ceil(distanceKm * 3.0 + 1.5);
      return Math.max(3, rawMinutes, cityCorrected);
    },
    drawRouteLine(coords, estimate, fitRoute = true, dashed = false) {
      if (!this.map || !window.ymaps || !coords || coords.length < 2) return;
      this.removeCurrentRoute();
      const line = raw(new window.ymaps.Polyline(coords, {
        hintContent: `Маршрут: ${estimate.distance_km} км, ${estimate.estimated_minutes} мин.`,
      }, {
        strokeWidth: dashed ? 5 : 6,
        strokeOpacity: dashed ? 0.7 : 0.85,
        strokeStyle: dashed ? 'shortdash' : 'solid',
      }));
      this.currentRoute = line;
      this.map.geoObjects.add(line);
      if (fitRoute) this.fitRouteBounds(coords);
    },
    fitRouteBounds(coords) {
      if (!this.map || !Array.isArray(coords) || coords.length < 2) return;
      const valid = coords
        .map(c => [Number(c[0]), Number(c[1])])
        .filter(c => Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 90 && Math.abs(c[1]) <= 180);
      if (valid.length < 2) return;
      const lats = valid.map(c => c[0]);
      const lons = valid.map(c => c[1]);
      const minLat = Math.min(...lats);
      const maxLat = Math.max(...lats);
      const minLon = Math.min(...lons);
      const maxLon = Math.max(...lons);
      if ((maxLat - minLat) > 3 || (maxLon - minLon) > 3) {
        console.warn('Route bounds look too large, skip automatic map fitting');
        return;
      }
      this.map.setBounds([[minLat, minLon], [maxLat, maxLon]], { checkZoomRange: true, zoomMargin: [60, 60, 60, 60] }).then(() => {
        const zoom = this.map.getZoom();
        if (zoom < 12) this.map.setZoom(12, { duration: 200 });
        if (zoom > 16) this.map.setZoom(16, { duration: 200 });
      }).catch(() => {});
    },
    approxRouteEstimate(from, to) {
      const straight = this.haversineKm(from[0], from[1], to[0], to[1]);
      const roadKm = straight * 1.75;
      const minutes = Math.max(3, Math.round((roadKm / 14) * 60 + 3));
      return { distance_km: Number(roadKm.toFixed(1)), estimated_minutes: minutes };
    },
    approxMultiPointEstimate(points) {
      let distance = 0;
      for (let i = 1; i < points.length; i++) {
        distance += this.haversineKm(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]) * 1.75;
      }
      const minutes = Math.max(3, Math.round((distance / 14) * 60 + 3));
      return { distance_km: Number(distance.toFixed(1)), estimated_minutes: minutes };
    },
    approxPickupEta(points, pickupPointIndex) {
      if (!pickupPointIndex) return 0;
      const estimate = this.approxMultiPointEstimate(points.slice(0, pickupPointIndex + 1));
      return estimate.estimated_minutes;
    },
    haversineKm(lat1, lon1, lat2, lon2) {
      const r = 6371;
      const toRad = (x) => x * Math.PI / 180;
      const dLat = toRad(lat2 - lat1);
      const dLon = toRad(lon2 - lon1);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
      return 2 * r * Math.asin(Math.sqrt(a));
    },
    closestRouteIndex(coords, point) {
      let bestIndex = 0;
      let bestDistance = Infinity;
      coords.forEach((coord, idx) => {
        const d = this.haversineKm(coord[0], coord[1], point[0], point[1]);
        if (d < bestDistance) {
          bestDistance = d;
          bestIndex = idx;
        }
      });
      return bestIndex;
    },
    buildAnimationPath(coords) {
      if (!coords || coords.length < 2) return coords || [];
      const segmentLengths = [];
      let total = 0;
      for (let i = 1; i < coords.length; i++) {
        const d = this.haversineKm(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
        segmentLengths.push(d);
        total += d;
      }
      const targetFrames = 720;
      const path = [coords[0]];
      for (let i = 1; i < coords.length; i++) {
        const from = coords[i - 1];
        const to = coords[i];
        const frames = Math.max(2, Math.round((segmentLengths[i - 1] / Math.max(total, 0.001)) * targetFrames));
        for (let step = 1; step <= frames; step++) {
          const t = step / frames;
          path.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
        }
      }
      return path;
    },
    async startTripSimulation(trip) {
      if (trip && trip.status !== 'started' && this.me && trip.driver && trip.driver.id === this.me.id) await this.startTrip(trip.id);
      if (!this.map || !window.ymaps) {
        this.show('Карта пока не загружена', 'alert-warning');
        return;
      }
      this.stopSimulation();
      const { points, stops } = this.routePointsForTrip(trip);
      const route = await this.showRouteByPoints(points, { fitRoute: true, stops, message: false });
      if (!route || !route.coords || route.coords.length < 2) {
        this.show('Не удалось запустить движение по маршруту', 'alert-warning');
        return;
      }
      const path = this.buildAnimationPath(route.coords);
      const passengerStops = stops.map(stop => ({
        ...stop,
        routeIndex: this.closestRouteIndex(path, stop.coords),
        picked: false,
      })).sort((a, b) => a.routeIndex - b.routeIndex);
      const car = raw(new window.ymaps.Placemark(path[0], {
        iconCaption: '🚗',
        hintContent: 'Автомобиль',
      }, { preset: 'islands#redDotIconWithCaption' }));
      this.map.geoObjects.add(car);
      this.simulation = {
        running: true,
        progress: 'Поездка началась',
        marker: car,
        timer: null,
        coords: path,
        index: 0,
        stops: passengerStops,
        tripId: trip.id,
        driverId: trip.driver ? trip.driver.id : null,
        pauseUntil: 0,
        pickupHideAt: 0,
        pausedStop: null,
      };
      this.simulation.timer = window.setInterval(() => {
        if (!this.simulation.running) return;
        const now = Date.now();
        if (this.simulation.pausedStop) {
          if (this.simulation.pickupHideAt && now >= this.simulation.pickupHideAt) {
            const stopToHide = this.simulation.pausedStop;
            const markerIndex = this.routeStopMarkers.findIndex(marker => {
              const c = marker.geometry.getCoordinates();
              return Math.abs(c[0] - stopToHide.coords[0]) < 0.00001 && Math.abs(c[1] - stopToHide.coords[1]) < 0.00001;
            });
            if (markerIndex >= 0) {
              this.map.geoObjects.remove(this.routeStopMarkers[markerIndex]);
              this.routeStopMarkers.splice(markerIndex, 1);
            }
            this.simulation.pickupHideAt = 0;
            this.simulation.progress = `${stopToHide.title.split(':')[0]} сел(а) в машину`;
          }
          if (now < this.simulation.pauseUntil) return;
          this.simulation.pausedStop = null;
        }
        const step = Math.max(1, Number(this.simulationSpeed || 1));
        this.simulation.index = Math.min(this.simulation.index + step, this.simulation.coords.length - 1);
        const coord = this.simulation.coords[this.simulation.index];
        this.simulation.marker.geometry.setCoordinates(coord);
        const percent = Math.round((this.simulation.index / Math.max(1, this.simulation.coords.length - 1)) * 100);
        if (percent % 5 === 0) this.simulation.progress = `Автомобиль в пути: ${percent}%`;
        const nextStop = this.simulation.stops.find(stop => !stop.picked && this.simulation.index >= stop.routeIndex);
        if (nextStop) {
          nextStop.picked = true;
          this.simulation.pausedStop = nextStop;
          this.simulation.pickupHideAt = now + 1500;
          this.simulation.pauseUntil = now + 3000;
          this.simulation.progress = `Автомобиль подъехал к ${nextStop.title.split(':')[0]}`;
          return;
        }
        if (this.simulation.index >= this.simulation.coords.length - 1) {
          this.finishSimulation();
        }
      }, 80);
    },
    finishSimulation() {
      if (this.simulation.timer) window.clearInterval(this.simulation.timer);
      this.simulation.timer = null;
      this.simulation.running = false;
      this.simulation.progress = 'Автомобиль прибыл в офис. Водитель может завершить поездку кнопкой в карточке поездки.';
    },
    stopSimulation() {
      if (this.simulation.timer) window.clearInterval(this.simulation.timer);
      if (this.simulation.marker && this.map) {
        try { this.map.geoObjects.remove(this.simulation.marker); } catch {}
      }
      this.simulation = { running: false, progress: '', marker: null, timer: null, coords: [], index: 0, stops: [], pauseUntil: 0, pickupHideAt: 0, pausedStop: null };
    },
  },
}).mount('#app');
