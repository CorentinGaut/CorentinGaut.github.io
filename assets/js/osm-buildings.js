// Bâtiments OpenStreetMap chargés à la volée (API Overpass) hors de France, là où regarde la caméra.
// Découpage en tuiles Web-Mercator z15 (~1,2 km) ; chaque tuile = un seul maillage extrudé,
// posé dans un repère local est / nord / haut fourni par la page (anchor), qui suit le relief.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const Z = 15, N = 2 ** Z, rad = Math.PI / 180, M_PER_DEG = 111320;
// serveurs Overpass publics, essayés dans l'ordre ; celui qui a répondu passe en tête
const ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
];
const MAX_TILES = 40, MAX_REQ = 2, RETRY_MS = 60000, MAX_PER_TILE = 6000;
const LEVEL_M = 3.2, DEFAULT_H = 9;

const tileX = (lon) => Math.floor((lon + 180) / 360 * N);
const tileY = (lat) => Math.floor((1 - Math.log(Math.tan(lat * rad) + 1 / Math.cos(lat * rad)) / Math.PI) / 2 * N);
const lonOf = (x) => x / N * 360 - 180;
const latOf = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / N))) / rad;

function num(v) {
    if (v == null) return NaN;
    const m = String(v).replace(',', '.').match(/-?\d+(\.\d+)?/);
    if (!m) return NaN;
    return /ft|'/.test(v) ? +m[0] * 0.3048 : +m[0];
}
function heights(t) {
    let h = num(t.height);
    if (!(h > 0)) h = num(t['building:levels']) * LEVEL_M + (num(t['roof:levels']) * LEVEL_M || 0);
    if (!(h > 0)) h = DEFAULT_H;
    let b = num(t.min_height);
    if (!(b >= 0)) b = num(t['building:min_level']) * LEVEL_M;
    if (!(b >= 0) || b >= h) b = 0;
    return [b, Math.min(h, 900)];
}
// anneau fermé de {lat, lon} → tableau de points sans le doublon final
function ring(geom) {
    if (!geom || geom.length < 4) return null;
    const a = geom[0], z = geom[geom.length - 1];
    if (a.lat !== z.lat || a.lon !== z.lon) return null;
    return geom.slice(0, -1);
}

/**
 * @param {object} o
 * @param {object} o.view                  GlobeView iTowns
 * @param {(lon:number, lat:number) => object} o.anchor      crée un repère local posé au sol
 * @param {(a:object) => void} o.drop      supprime un repère
 * @param {(lon:number, lat:number) => number|null} o.ground  altitude du sol (DEM chargé)
 * @param {(lon:number, lat:number) => boolean} o.exclude     zone couverte par une autre source (France)
 * @param {() => {lon:number, lat:number, r:number}[]} o.clear  zones à laisser vides (objets 3D de la page)
 */
export function createOsmBuildings({ view, anchor, drop, ground, exclude, clear }) {
    const material = new THREE.MeshLambertMaterial({ color: 0xebe6dc });
    const tiles = new Map();          // clé → { state: 'loading'|'done'|'failed', at, a, mesh, cx, cy }
    let queue = [], running = 0, target = null;

    function build(t, data) {
        const lon0 = lonOf(t.x + 0.5), lat0 = latOf(t.y + 0.5);
        const w = lonOf(t.x), e = lonOf(t.x + 1), n = latOf(t.y), s = latOf(t.y + 1);
        const kx = M_PER_DEG * Math.cos(lat0 * rad);
        const g0 = ground(lon0, lat0);
        const zones = clear();
        const geoms = [];
        for (const el of data.elements || []) {
            if (geoms.length >= MAX_PER_TILE) break;
            let outer, inner = [];
            if (el.type === 'way') outer = [ring(el.geometry)];
            else if (el.type === 'relation') {
                outer = (el.members || []).filter((m) => m.role === 'outer').map((m) => ring(m.geometry));
                inner = (el.members || []).filter((m) => m.role === 'inner').map((m) => ring(m.geometry)).filter(Boolean);
            }
            outer = (outer || []).filter(Boolean);
            if (!outer.length) continue;
            // centre de l'emprise : sert au dédoublonnage entre tuiles et aux exclusions
            let clat = 0, clon = 0;
            outer[0].forEach((p) => { clat += p.lat; clon += p.lon; });
            clat /= outer[0].length; clon /= outer[0].length;
            if (clon < w || clon >= e || clat <= s || clat > n) continue;
            if (exclude(clon, clat)) continue;
            if (zones.some((zn) => Math.hypot((clon - zn.lon) * kx, (clat - zn.lat) * M_PER_DEG) < zn.r)) continue;
            const [b, h] = heights(el.tags || {});
            const gz = ground(clon, clat);
            const dz = g0 != null && gz != null ? gz - g0 : 0;
            const toV = (p) => new THREE.Vector2((p.lon - lon0) * kx, (p.lat - lat0) * M_PER_DEG);
            for (const o of outer) {
                const shape = new THREE.Shape(o.map(toV));
                inner.forEach((r) => shape.holes.push(new THREE.Path(r.map(toV))));
                const geo = new THREE.ExtrudeGeometry(shape, { depth: h - b, bevelEnabled: false });
                geo.deleteAttribute('uv');
                geo.translate(0, 0, b + dz);
                geoms.push(geo);
            }
        }
        if (!geoms.length) return;
        const merged = mergeGeometries(geoms, false);
        geoms.forEach((g) => g.dispose());
        if (!merged) return;
        t.a = anchor(lon0, lat0);
        t.mesh = new THREE.Mesh(merged, material);
        t.a.root.add(t.mesh);
        view.notifyChange(view.camera3D);
    }

    async function query(t) {
        const s = latOf(t.y + 1), n = latOf(t.y), w = lonOf(t.x), e = lonOf(t.x + 1);
        const bb = [s, w, n, e].map((v) => v.toFixed(6)).join(',');
        const body = 'data=' + encodeURIComponent(
            `[out:json][timeout:25];(way["building"](${bb});relation["building"]["type"="multipolygon"](${bb}););out geom;`);
        for (const url of [...ENDPOINTS]) {
            try {
                const r = await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
                // certains serveurs renvoient une page d'erreur XHTML avec un statut 200
                if (r.ok && /json/.test(r.headers.get('content-type') || '')) {
                    const d = await r.json();
                    if (d.remark && !d.elements.length && /error/i.test(d.remark)) continue;
                    ENDPOINTS.splice(ENDPOINTS.indexOf(url), 1); ENDPOINTS.unshift(url);
                    return d;
                }
            } catch (err) { /* réseau ou réponse illisible : on essaie le serveur suivant */ }
        }
        throw new Error('overpass');
    }

    function pump() {
        while (running < MAX_REQ && queue.length) {
            const t = queue.shift();
            if (t.state !== 'queued') continue;
            t.state = 'loading'; running++;
            query(t)
                .then((d) => { t.state = 'done'; build(t, d); evict(); })
                .catch(() => { t.state = 'failed'; t.at = Date.now(); })
                .finally(() => { running--; pump(); });
        }
    }

    function evict() {
        const done = [...tiles.values()].filter((t) => t.state === 'done');
        if (done.length <= MAX_TILES || !target) return;
        const d = (t) => Math.hypot(t.x - target.x, t.y - target.y);
        done.sort((a, b) => d(b) - d(a)).slice(0, done.length - MAX_TILES).forEach((t) => {
            if (t.mesh) { t.mesh.geometry.dispose(); drop(t.a); }
            tiles.delete(t.key);
        });
    }

    // appelée par la page quand la caméra s'est arrêtée près du sol ; lon/lat = point visé
    function update(lon, lat) {
        const cx = tileX(lon), cy = tileY(lat);
        target = { x: cx, y: cy };
        const want = [];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) want.push({ x: cx + dx, y: cy + dy });
        want.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
        // on oublie les demandes en attente pour l'ancien point de vue
        queue.forEach((t) => { if (t.state === 'queued') tiles.delete(t.key); });
        queue = [];
        for (const { x, y } of want) {
            const key = x + '/' + y;
            const old = tiles.get(key);
            if (old && (old.state !== 'failed' || Date.now() - old.at < RETRY_MS)) continue;
            if (exclude(lonOf(x + 0.5), latOf(y + 0.5)) && exclude(lonOf(x), latOf(y)) && exclude(lonOf(x + 1), latOf(y + 1))) continue;
            const t = { key, x, y, state: 'queued' };
            tiles.set(key, t);
            queue.push(t);
        }
        pump();
    }

    return { update };
}
