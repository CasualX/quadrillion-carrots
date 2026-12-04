document.addEventListener('alpine:init', () => {
  Alpine.data('mapViewer', () => {
    const numberFormat = new Intl.NumberFormat('en-US');
    const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const progressKey = 'quadrillion-carrots:done:';
    const pointers = new Map();
    const features = new Map();
    const graphics = new Map();
    const levelGraphics = new Map();
    const markerOutlines = new Map();
    const routes = new Map();
    let svg;
    let viewBox;
    let committedScale;
    let zoomFrame;
    let zoomCommitTimer;
    let levelTransition;
    let observer;
    let gesture;
    let returnFocus;

    return {
      ready: false,
      error: '',
      levels: [],
      entities: [],
      types: {},
      byId: {},
      levelId: 'surface',
      categories: [],
      query: '',
      progressFilter: 'all',
      completed: {},
      progressUnavailable: false,
      explorerOpen: true,
      selectedId: null,
      hoverId: null,
      dragging: false,
      zoom: 1,
      maxZoom: 12,
      center: { x: 0, y: 0 },
      frame: { left: 0, top: 0, width: 0, height: 0 },

      async init() {
        try {
          const [data, markup] = await Promise.all([
            this.load('./data.json', 'json'),
            this.load('./map.svg', 'text'),
          ]);
          const documentRoot = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
          if (documentRoot.localName !== 'svg') throw new Error('Invalid map SVG');
          svg = this.$refs.viewport.appendChild(document.importNode(documentRoot, true));
          viewBox = svg.viewBox.baseVal;
          svg.addEventListener('click', event => {
            const link = event.target.closest('.map-level-link');
            if (link) this.followLink(event, link.getAttribute('href'), 'level');
          });
          svg.addEventListener('focusin', event => {
            if (event.target.matches('.map-level-link:focus-visible')) this.revealLevelLink(event.target);
          });

          this.levels = data.levels;
          this.types = data.types;
          this.entities = data.entities;
          this.byId = Object.fromEntries(data.entities.map(item => [item.id, item]));
          this.loadProgress();
          for (const level of data.levels) routes.set(this.levelHref(level.id), { level: level.id });
          for (const item of data.entities) routes.set(this.featureHref(item), { level: item.level, id: item.id });
          for (const element of svg.querySelectorAll('[data-feature]')) {
            const id = element.dataset.feature;
            if (!features.has(id)) features.set(id, []);
            features.get(id).push(element);
            if (element.id === id) graphics.set(id, element);
          }
          for (const level of data.levels) {
            const layer = svg.querySelector('#level-' + level.id);
            levelGraphics.set(level.id, layer);
            markerOutlines.set(level.id, ['hovered', 'selected'].map(state => {
              const outline = document.createElementNS(svg.namespaceURI, 'circle');
              outline.setAttribute('class', 'marker-outline ' + state);
              outline.style.display = 'none';
              return layer.appendChild(outline);
            }));
          }

          this.$watch('categories', () => this.updateFilter());
          this.$watch('query', () => this.updateFilter());
          this.$watch('progressFilter', () => this.updateFilter());
          this.$watch('selectedId', () => {
            this.updateFilter(false);
            this.updateHighlights();
          });
          this.$watch('hoverId', () => this.updateHighlights());
          this.updateFilter();
          this.ready = true;
          this.fit();
          await this.$nextTick();
          this.resize();
          this.restoreRoute();
          observer = new ResizeObserver(() => this.resize());
          observer.observe(this.$refs.viewport);
          observer.observe(this.$refs.mapFrame);
        } catch (error) {
          this.error = location.protocol === 'file:'
            ? 'Serve the docs folder over HTTP to load the map and its data.'
            : 'Could not load the map. Reload the page to try again.';
          console.error(error);
        }
      },

      destroy() {
        observer?.disconnect();
        this.cancelZoomPreview();
        this.cancelLevelTransition();
      },

      async load(path, method) {
        const response = await fetch(path);
        if (!response.ok) throw new Error(`Could not load ${path} (${response.status})`);
        return response[method]();
      },

      format(value) {
        return numberFormat.format(value);
      },

      get allFields() {
        return this.entities.filter(item => item.type === 'field');
      },

      get totalCarrots() {
        return this.allFields.reduce((total, item) => total + item.carrots, 0);
      },

      get level() {
        return this.levels.find(level => level.id === this.levelId);
      },

      get levelName() {
        return this.level?.name ?? '';
      },

      get matchingFeatures() {
        const words = this.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
        return this.entities.filter(item => {
          if (this.categories.length && !this.categories.includes(item.type)) return false;
          if (!words.length) return true;
          const searchable = [
            item.name, ...this.types[item.type], this.byId[item.zone]?.name,
            item.reward, item.sceneObject, item.destination, item.requirement, item.cost, item.note,
            item.energyBall != null ? 'energy ball ' + item.energyBall : '',
            item.type === 'field' && item.mandrakes > 0 ? 'mandrake spawn' : '',
          ].join(' ').toLowerCase();
          return words.every(word => searchable.includes(word));
        });
      },

      get results() {
        return this.matchingFeatures.filter(item => item.level === this.levelId && (
          this.progressFilter === 'all' || this.isDone(item.id) === (this.progressFilter === 'done')
        ));
      },

      get progressSummary() {
        const matching = this.matchingFeatures;
        const done = matching.filter(item => this.isDone(item.id)).length;
        return this.format(done) + ' of ' + this.format(matching.length) + ' done';
      },

      isDone(id) {
        return this.completed[id] === true;
      },

      get hasDone() {
        return Object.values(this.completed).some(Boolean);
      },

      clearDone() {
        if (!this.hasDone || !window.confirm('Clear all Done marks?')) return;
        try {
          for (const key of Object.keys(localStorage)) {
            if (key.startsWith(progressKey)) localStorage.removeItem(key);
          }
        } catch {
          this.progressUnavailable = true;
        }
        this.completed = {};
        this.updateFilter(false);
        this.$refs.progressFilter.focus({ preventScroll: true });
      },

      loadProgress() {
        try {
          const done = this.entities.filter(item => localStorage.getItem(progressKey + item.id) === '1');
          this.completed = Object.fromEntries(done.map(item => [item.id, true]));
        } catch {
          this.progressUnavailable = true;
        }
      },

      setDone(id, event) {
        const control = event.currentTarget;
        const list = control.closest('.search-results');
        const index = list && document.activeElement === control
          ? [...list.querySelectorAll('input')].indexOf(control) : -1;
        const progressFilter = this.$refs.progressFilter;
        const done = control.checked;
        this.completed[id] = done;
        try {
          if (done) localStorage.setItem(progressKey + id, '1');
          else localStorage.removeItem(progressKey + id);
        } catch {
          this.progressUnavailable = true;
        }
        this.updateFilter(false);

        if (index >= 0 && this.progressFilter !== 'all') {
          this.$nextTick(() => {
            if (control.isConnected) return;
            const remaining = list.querySelectorAll('input');
            (remaining[index] ?? remaining[index - 1] ?? progressFilter)?.focus();
          });
        }
      },

      syncProgress(event) {
        if (!this.ready) return;
        if (event.key === null) {
          this.loadProgress();
        } else {
          if (!event.key.startsWith(progressKey)) return;
          const id = event.key.slice(progressKey.length);
          if (!Object.hasOwn(this.byId, id)) return;
          this.completed[id] = event.newValue === '1';
        }
        this.updateFilter(false);
      },

      get selected() {
        return this.byId[this.selectedId];
      },

      get selectedFields() {
        if (this.selected?.type !== 'zone') return [];
        return this.allFields.filter(field => field.zone === this.selectedId).sort((a, b) => a.number - b.number);
      },

      get detailFacts() {
        const item = this.selected;
        if (!item) return [];

        if (item.type === 'zone') {
          const fields = this.selectedFields;
          const carrots = fields.reduce((total, field) => total + field.carrots, 0);
          return [['Fields', fields.length], ['Carrots', carrots]]
            .filter(([, count]) => count > 0)
            .map(([label, count]) => [label, this.format(count)]);
        }
        if (item.type === 'field') {
          return [
            ['Carrots', item.carrots > 0 ? this.format(item.carrots) : null], ['Reward', item.reward],
            ['Mandrakes', this.format(item.mandrakes)], ['Explosive carrots', this.format(item.explosives)],
          ].filter(([, value]) => value != null);
        }

        return [
          ['Purchase prices (coins)', item.purchasePrices?.map(price => this.format(price)).join(' / ')],
          ['Coins', item.coins != null ? this.format(item.coins) : null],
          ['Pickups', item.pickups],
          ['Cost', item.cost],
          ['Reward', item.reward],
          ['Energy ball', item.energyBall],
          ['Destination', item.destination],
          ['Unlock condition', item.requirement],
          ['Stop', item.stop],
          ['Base buff', item.baseBuffSeconds && item.baseBuffSeconds + ' s'],
          ['Base cooldown', item.baseCooldownSeconds && item.baseCooldownSeconds + ' s'],
        ].filter(([, value]) => value != null);
      },

      coordinateText(coords) {
        return Object.entries(coords ?? {}).map(([axis, value]) => axis.toUpperCase() + ' ' + value).join(' · ');
      },

      resultContext(item) {
        const zone = this.byId[item.zone]?.name;
        if (item.type === 'field') return [zone, item.reward].filter(Boolean).join(' · ');
        if (item.type === 'zone') return '';
        if (item.energyBall != null) return zone + ' · Energy ball ' + item.energyBall;
        const type = item.name === this.types[item.type][0] ? null : this.types[item.type][0];
        return [type, zone ?? item.sceneObject ?? this.coordinateText(item.coordinates)].filter(Boolean).join(' · ');
      },

      updateFilter(resetScroll = true) {
        for (const [level, element] of levelGraphics) {
          element.style.display = this.levelId === level ? '' : 'none';
        }
        svg.classList.toggle('fields-hidden', this.categories.length > 0 && !this.categories.includes('field'));
        const visible = new Set(this.results.map(item => item.id));
        if (this.selectedId) visible.add(this.selectedId);
        for (const [id, elements] of features) {
          for (const element of elements) {
            element.classList.toggle('filtered', !visible.has(id));
            element.classList.toggle('is-done', this.isDone(id));
          }
        }
        if (!visible.has(this.hoverId)) this.hoverId = null;
        if (resetScroll && this.$refs.results) this.$refs.results.scrollTop = 0;
      },

      updateHighlights() {
        const hovered = this.byId[this.hoverId];
        const selected = this.selected;
        for (const [id, elements] of features) {
          const related = hovered?.zone === id || selected?.zone === id;
          for (const element of elements) {
            element.classList.toggle('is-hovered', id === this.hoverId);
            element.classList.toggle('is-selected', id === this.selectedId);
            element.classList.toggle('is-related', related);
          }
        }
        for (const [level, [hoverOutline, selectionOutline]] of markerOutlines) {
          this.showMarkerOutline(hoverOutline, hovered?.level === level && hovered.id !== selected?.id ? hovered : null);
          this.showMarkerOutline(selectionOutline, selected?.level === level ? selected : null);
        }
      },

      showMarkerOutline(outline, item) {
        const marker = item && graphics.get(item.id);
        const visible = marker?.classList.contains('map-marker');
        outline.style.display = visible ? '' : 'none';
        if (!visible) return;
        const { x, y, width, height } = marker.getBBox();
        const radius = Math.max(-x, -y, x + width, y + height) + 2;
        outline.setAttribute('r', radius);
        outline.setAttribute('transform', marker.getAttribute('transform'));
      },

      toggleCategory(type) {
        this.categories = this.categories.includes(type)
          ? this.categories.filter(category => category !== type)
          : [...this.categories, type];
      },

      clearFilters() {
        this.categories = [];
        this.query = '';
        this.progressFilter = 'all';
        this.$refs.search.focus();
      },

      toggleExplorer() {
        this.explorerOpen = !this.explorerOpen;
        const toggle = this.explorerOpen ? this.$refs.hideExplorer : this.$refs.openExplorer;
        this.$nextTick(() => toggle.focus({ preventScroll: true }));
      },

      levelHref(id) {
        return id === 'surface' ? '#/' : '#/level-' + slug(id);
      },

      featureHref(item) {
        if (item.type === 'zone') return '#/' + slug(item.name);
        if (item.type === 'field') return '#/' + slug(this.byId[item.zone].name + ' ' + item.name);
        return '#/' + slug(item.id);
      },

      followLink(event, href, source) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (source === 'level') this.switchLevel(href);
        else this.navigate(href, source, event.currentTarget);
      },

      switchLevel(href) {
        const viewport = this.$refs.viewport;
        if (!svg.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          this.navigate(href, 'level');
          viewport.focus({ preventScroll: true });
          return;
        }

        const overlay = document.createElement('div');
        overlay.className = 'level-transition';
        overlay.inert = true;
        overlay.setAttribute('aria-hidden', 'true');
        const snapshot = svg.cloneNode(false);
        const outgoing = levelGraphics.get(this.levelId).cloneNode(true);
        outgoing.removeAttribute('id');
        // The copy shares the live SVG's definitions without duplicating feature IDs.
        outgoing.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
        snapshot.append(outgoing);
        overlay.append(snapshot);

        this.navigate(href, 'level');
        viewport.focus({ preventScroll: true });
        viewport.append(overlay);

        const timing = { duration: 260, easing: 'cubic-bezier(.2, .75, .3, 1)', fill: 'both' };
        const fadeOut = overlay.animate([{ opacity: 1 }, { opacity: 1, offset: .12 }, { opacity: 0 }], timing);
        const fadeIn = svg.animate([{ opacity: 0 }, { opacity: 1 }], timing);
        levelTransition = { overlay, animations: [fadeOut, fadeIn] };
        fadeOut.onfinish = () => this.cancelLevelTransition();
      },

      cancelLevelTransition() {
        if (!levelTransition) return;
        levelTransition.overlay.remove();
        for (const animation of levelTransition.animations) animation.cancel();
        levelTransition = undefined;
      },

      rememberView() {
        history.replaceState({
          ...history.state,
          view: {
            x: this.center.x, y: this.center.y, zoom: this.zoom, categories: [...this.categories],
            query: this.query, progressFilter: this.progressFilter,
          },
        }, '');
      },

      navigate(href, source, trigger) {
        const previous = location.hash || '#/';
        if (previous === href) return;
        this.rememberView();
        history.pushState({ from: previous }, '', href);
        this.restoreRoute(source, trigger);
      },

      restoreRoute(source, trigger) {
        this.cancelLevelTransition();
        const href = location.hash || '#/';
        const route = routes.get(href) ?? routes.get('#/');
        if (!routes.has(href)) history.replaceState(null, '', '#/');

        const previousSelection = this.selectedId;
        const levelChanged = route.level !== this.levelId;
        this.levelId = route.level;
        this.selectedId = route.id ?? null;
        this.hoverId = null;
        const view = history.state?.view;
        if (view) {
          this.categories = view.categories ?? (Object.hasOwn(this.types, view.category) ? [view.category] : []);
          this.query = view.query;
          this.progressFilter = view.progressFilter ?? 'all';
          this.center = { x: view.x, y: view.y };
          this.zoom = view.zoom;
        } else if (levelChanged || !this.selectedId) {
          this.fit();
        }
        this.updateFilter(levelChanged);
        this.draw();
        if (!this.selectedId) {
          if (previousSelection && source !== 'level') this.focusAfterDetails();
          return;
        }

        const item = this.selected;
        const panel = this.$refs.inspector;
        if (source === 'list' || source === 'map') returnFocus = trigger ?? this.$refs.viewport;
        this.$nextTick(() => {
          if (!panel || this.selectedId !== item.id) return;
          if (!view) this.showFeature(item, panel.getBoundingClientRect(), source !== 'map');
          panel.scrollTop = 0;
          panel.querySelector('[data-detail-title]')?.focus({ preventScroll: true });
        });
      },

      closeDetails() {
        const overview = this.levelHref(this.levelId);
        if (history.state?.from === overview) {
          this.rememberView();
          history.back();
        } else {
          this.navigate(overview, 'close');
        }
      },

      focusAfterDetails() {
        const targets = [returnFocus, this.$refs.search, this.$refs.openExplorer, this.$refs.viewport];
        this.$nextTick(() => {
          targets.find(target => target?.isConnected && !target.closest('[inert]') && target.getClientRects().length)
            ?.focus({ preventScroll: true });
        });
      },

      resize() {
        const { clientWidth: width, clientHeight: height } = this.$refs.viewport;
        if (!width || !height) return;
        const { offsetLeft: left, offsetTop: top, clientWidth: frameWidth, clientHeight: frameHeight } = this.$refs.mapFrame;
        this.frame = { left, top, width: Math.max(1, frameWidth), height: Math.max(1, frameHeight) };
        this.draw();
      },

      get scale() {
        if (!this.level) return 0;
        const [, , width, height] = this.level.bounds;
        return Math.min(this.frame.width / width, this.frame.height / height) * this.zoom;
      },

      get frameCenter() {
        return {
          x: this.frame.left + this.frame.width / 2,
          y: this.frame.top + this.frame.height / 2,
        };
      },

      fit() {
        if (!this.level) return;
        const [x, y, width, height] = this.level.bounds;
        this.center = { x: x + width / 2, y: y + height / 2 };
        this.zoom = 1;
        this.draw();
      },

      draw(preview = false) {
        const scale = this.scale;
        if (!svg || !scale) return;
        const [x, y, mapWidth, mapHeight] = this.level.bounds;
        const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
        const getCenter = (position, start, extent, view) => {
          const room = Math.max(0, extent / 2 - view / 2) + (extent * .22 * (1 - 1 / this.zoom));
          const middle = start + extent / 2;
          return clamp(position, middle - room, middle + room);
        };
        this.center = {
          x: getCenter(this.center.x, x, mapWidth, this.frame.width / scale),
          y: getCenter(this.center.y, y, mapHeight, this.frame.height / scale),
        };

        if (preview) {
          zoomFrame ??= requestAnimationFrame(() => {
            zoomFrame = undefined;
            this.positionMap(this.scale);
          });
          return;
        }

        this.cancelZoomPreview();
        if (scale !== committedScale) {
          svg.style.width = `${viewBox.width * scale}px`;
          svg.style.height = `${viewBox.height * scale}px`;
          committedScale = scale;
        }
        this.positionMap(scale);
      },

      positionMap(scale) {
        const middle = this.frameCenter;
        const x = middle.x - (this.center.x - viewBox.x) * scale;
        const y = middle.y - (this.center.y - viewBox.y) * scale;
        const translate = `translate(${x}px, ${y}px)`;
        // The preview and committed size use the same camera and top-left origin.
        svg.style.transform = scale === committedScale
          ? translate
          : `${translate} scale(${scale / committedScale})`;
      },

      revealLevelLink(link) {
        const viewport = this.$refs.viewport.getBoundingClientRect();
        const rect = link.getBoundingClientRect();
        const { left, top, width, height } = this.frame;
        const x = rect.left - viewport.left;
        const y = rect.top - viewport.top;
        if (x >= left && x + rect.width <= left + width && y >= top && y + rect.height <= top + height) return;
        const middle = this.frameCenter;
        this.panBy(x + rect.width / 2 - middle.x, y + rect.height / 2 - middle.y);
      },

      cancelZoomPreview() {
        cancelAnimationFrame(zoomFrame);
        clearTimeout(zoomCommitTimer);
        zoomFrame = zoomCommitTimer = undefined;
      },

      showFeature(item, panel, reframe) {
        if (zoomFrame !== undefined) this.draw();
        const element = graphics.get(item.id);
        const screenToMap = svg?.getScreenCTM()?.inverse();
        if (!element || !screenToMap || !this.scale) return;
        const rect = element.getBoundingClientRect();
        const screenPoint = new DOMPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const covered = screenPoint.x >= panel.left && screenPoint.x <= panel.right &&
          screenPoint.y >= panel.top && screenPoint.y <= panel.bottom;
        if (!reframe && !covered) return;

        const { left, top, width, height } = this.frame;
        const panelOnRight = panel.left > left;
        const availableWidth = panelOnRight ? Math.max(1, panel.left - left - 12) : width;
        const availableHeight = panelOnRight ? height : Math.max(1, Math.min(height, panel.top - top - 8));
        if (reframe) {
          const desired = Math.min(
            availableWidth * .66 / Math.max(rect.width, 1),
            availableHeight * .66 / Math.max(rect.height, 1),
          ) * this.zoom;
          const max = item.type === 'zone' ? 3.2 : item.type === 'field' ? 5 : 4;
          this.zoom = Math.max(1, Math.min(max, desired));
        }
        const point = screenPoint.matrixTransform(screenToMap);
        const middle = this.frameCenter;
        this.center = {
          x: point.x + (middle.x - left - availableWidth / 2) / this.scale,
          y: point.y + (middle.y - top - availableHeight / 2) / this.scale,
        };
        this.draw();
      },

      zoomBy(factor, anchor, nextAnchor = anchor) {
        const oldScale = this.scale;
        if (!oldScale) return;
        const middle = this.frameCenter;
        anchor ??= middle;
        nextAnchor ??= anchor;
        const mapAnchor = {
          x: this.center.x + (anchor.x - middle.x) / oldScale,
          y: this.center.y + (anchor.y - middle.y) / oldScale,
        };
        this.zoom = Math.max(1, Math.min(this.maxZoom, this.zoom * factor));
        this.center = {
          x: mapAnchor.x - (nextAnchor.x - middle.x) / this.scale,
          y: mapAnchor.y - (nextAnchor.y - middle.y) / this.scale,
        };
        this.draw(true);
        clearTimeout(zoomCommitTimer);
        // Wheel and step controls have no zoom-end event. Pinch commits on pointer release.
        zoomCommitTimer = pointers.size < 2 ? setTimeout(() => this.draw(), 160) : undefined;
      },

      eventPoint(event) {
        const rect = this.$refs.viewport.getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
      },

      wheelZoom(event) {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.$refs.viewport.clientHeight : 1;
        const delta = Math.max(-180, Math.min(180, event.deltaY * unit));
        this.zoomBy(Math.exp(-delta * .002), this.eventPoint(event));
      },

      panBy(x, y) {
        if (!this.scale) return;
        this.center = { x: this.center.x + x / this.scale, y: this.center.y + y / this.scale };
        this.draw(zoomCommitTimer !== undefined || pointers.size >= 2);
      },

      mapKeys(event) {
        const pan = {
          ArrowLeft: [-70, 0], ArrowRight: [70, 0], ArrowUp: [0, -70], ArrowDown: [0, 70],
        };
        if (Object.hasOwn(pan, event.key)) this.panBy(...pan[event.key]);
        else if (['+', '='].includes(event.key)) this.zoomBy(1.35);
        else if (event.key === '-') this.zoomBy(1 / 1.35);
        else if (event.key === 'Home') this.fit();
        else if (event.key === 'Escape' && this.selectedId) this.closeDetails();
        else return;
        event.preventDefault();
      },

      featureAtPointer(event) {
        const hit = event.target.closest('[data-feature]:not(.filtered)');
        if (!hit?.classList.contains('map-marker')) return hit?.dataset.feature ?? null;

        // Full hit areas can overlap. Pick the marker whose center is closest.
        const { clientX, clientY } = event;
        const candidates = new Set(document.elementsFromPoint(clientX, clientY)
          .map(element => element.closest('.map-marker:not(.filtered)')).filter(Boolean));
        let nearest = hit;
        let distance = Infinity;
        for (const marker of candidates) {
          const center = marker.getScreenCTM();
          const offset = Math.hypot(center.e - clientX, center.f - clientY);
          if (offset >= distance) continue;
          nearest = marker;
          distance = offset;
        }
        return nearest.dataset.feature;
      },

      startPointer(event) {
        if (event.button !== 0 || !this.scale || event.target.closest('.map-level-link')) return;
        const point = this.eventPoint(event);
        if (!pointers.size) {
          gesture = { start: point, hit: this.featureAtPointer(event), moved: false };
        } else {
          gesture.moved = true;
          this.dragging = true;
          this.hoverId = null;
        }
        pointers.set(event.pointerId, point);
        if (pointers.size === 2) {
          clearTimeout(zoomCommitTimer);
          zoomCommitTimer = undefined;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
      },

      movePointer(event) {
        if (!pointers.has(event.pointerId)) {
          if (event.pointerType === 'mouse') {
            this.hoverId = this.featureAtPointer(event);
          }
          return;
        }
        const previous = pointers.get(event.pointerId);
        const current = this.eventPoint(event);
        if (pointers.size === 1 && !gesture.moved && Math.hypot(current.x - gesture.start.x, current.y - gesture.start.y) < 5) return;
        pointers.set(event.pointerId, current);
        gesture.moved = true;
        this.dragging = true;
        this.hoverId = null;

        if (pointers.size === 1) {
          this.panBy(previous.x - current.x, previous.y - current.y);
        } else if (pointers.size === 2) {
          const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)[1];
          const previousDistance = Math.hypot(previous.x - other.x, previous.y - other.y);
          const currentDistance = Math.hypot(current.x - other.x, current.y - other.y);
          if (!previousDistance || !currentDistance) return;
          const midpoint = point => ({ x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 });
          this.zoomBy(currentDistance / previousDistance, midpoint(previous), midpoint(current));
        }
      },

      endPointer(event) {
        if (!pointers.delete(event.pointerId)) return;
        if (pointers.size === 1) this.draw();
        if (pointers.size) return;
        if (event.type === 'pointerup' && !gesture.moved && gesture.hit) {
          this.navigate(this.featureHref(this.byId[gesture.hit]), 'map');
        }
        gesture = null;
        this.dragging = false;
      },
    };
  });
});
