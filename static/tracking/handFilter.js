/* Rock-solid pinch tracking for the browser hand loop.
   Three small pieces live here:
   - a 1-Euro filter for the six landmarks that drive aiming and pinch;
   - a palm-normalised pinch gate with release hysteresis;
   - a smoothed hand quaternion built from world landmarks.
   Every Three.js object is preallocated: update() is safe to call at 60 fps. */
import { Matrix4, Quaternion, Vector3 } from "three";
export const FILTERED_LANDMARKS = Object.freeze([0, 4, 5, 8, 9, 17]);
export const HAND_FILTER_DEFAULTS = Object.freeze({
    minCutoff: 1.2,
    beta: 0.04,
    dCutoff: 1.0,
    pinchEngage: 0.28,
    pinchRelease: 0.42,
    releaseHoldMs: 120,
    quaternionSmoothing: 0.35,
});
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = (value, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const pointOf = (landmark, target) => {
    target.x = finite(landmark?.x);
    target.y = finite(landmark?.y);
    target.z = finite(landmark?.z);
    return target;
};
/* One scalar, one axis. The high-speed cutoff follows the derivative so a
   still hand is very smooth while a fast pinch keeps its response. */
export class OneEuroScalar {
    minCutoff;
    beta;
    dCutoff;
    value = 0;
    derivative = 0;
    initialised = false;
    constructor(options = {}) {
        this.minCutoff = Math.max(0.001, finite(options.minCutoff, HAND_FILTER_DEFAULTS.minCutoff));
        this.beta = Math.max(0, finite(options.beta, HAND_FILTER_DEFAULTS.beta));
        this.dCutoff = Math.max(0.001, finite(options.dCutoff, HAND_FILTER_DEFAULTS.dCutoff));
    }
    reset(value = 0) {
        this.value = finite(value);
        this.derivative = 0;
        this.initialised = true;
        return this.value;
    }
    filter(value, dt) {
        const next = finite(value, this.value);
        if (!this.initialised) {
            this.initialised = true;
            this.value = next;
            this.derivative = 0;
            return next;
        }
        const step = clamp(finite(dt, 1 / 60), 1e-3, 0.25);
        const rawDerivative = (next - this.value) / step;
        const dAlpha = alphaFor(this.dCutoff, step);
        this.derivative = dAlpha * rawDerivative + (1 - dAlpha) * this.derivative;
        const cutoff = this.minCutoff + this.beta * Math.abs(this.derivative);
        const alpha = alphaFor(cutoff, step);
        this.value = alpha * next + (1 - alpha) * this.value;
        return this.value;
    }
}
function alphaFor(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * Math.max(0.001, cutoff));
    return 1 / (1 + tau / Math.max(1e-3, dt));
}
/* One filter per selected landmark axis, writing into a reusable pose. */
export class LandmarkFilter {
    filters;
    pose;
    constructor(options = {}) {
        this.filters = Array.from({ length: 21 }, () => [
            new OneEuroScalar(options),
            new OneEuroScalar(options),
            new OneEuroScalar(options),
        ]);
        this.pose = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
    }
    reset(landmarks) {
        for (let i = 0; i < 21; i += 1) {
            const point = landmarks?.[i];
            pointOf(point, this.pose[i]);
            this.filters[i][0].reset(this.pose[i].x);
            this.filters[i][1].reset(this.pose[i].y);
            this.filters[i][2].reset(this.pose[i].z);
        }
        return this.pose;
    }
    filter(landmarks, dt) {
        for (const index of FILTERED_LANDMARKS) {
            const point = landmarks?.[index];
            this.pose[index].x = this.filters[index][0].filter(finite(point?.x), dt);
            this.pose[index].y = this.filters[index][1].filter(finite(point?.y), dt);
            this.pose[index].z = this.filters[index][2].filter(finite(point?.z), dt);
        }
        return this.pose;
    }
}
/* Engage immediately below 0.28, release only after the ratio stays above
   0.42 for 120 ms. That delay is the stability buffer that stops a brief
   camera flicker from dropping a held part. */
export class PinchHysteresis {
    engage;
    release;
    releaseHoldMs;
    pinching = false;
    releaseStartedAt = -1;
    pinchStarted = false;
    pinchReleased = false;
    lastRatio = 9;
    constructor(options = {}) {
        this.engage = Math.max(0, finite(options.engage, HAND_FILTER_DEFAULTS.pinchEngage));
        this.release = Math.max(this.engage + 0.001, finite(options.release, HAND_FILTER_DEFAULTS.pinchRelease));
        this.releaseHoldMs = Math.max(0, finite(options.releaseHoldMs, HAND_FILTER_DEFAULTS.releaseHoldMs));
    }
    reset() {
        this.pinching = false;
        this.releaseStartedAt = -1;
        this.pinchStarted = false;
        this.pinchReleased = false;
        this.lastRatio = 9;
    }
    update(ratio, nowMs = 0) {
        const value = finite(ratio, 9);
        const now = finite(nowMs);
        const wasPinching = this.pinching;
        this.lastRatio = value;
        this.pinchStarted = false;
        this.pinchReleased = false;
        if (!this.pinching) {
            if (value < this.engage) {
                this.pinching = true;
                this.pinchStarted = true;
                this.releaseStartedAt = -1;
            }
            return this.pinching;
        }
        if (value < this.release) {
            this.releaseStartedAt = -1;
            return true;
        }
        if (this.releaseStartedAt < 0)
            this.releaseStartedAt = now;
        if (now - this.releaseStartedAt >= this.releaseHoldMs) {
            this.pinching = false;
            this.pinchReleased = wasPinching;
            this.releaseStartedAt = -1;
        }
        return this.pinching;
    }
}
/* Mirrored webcam mapping. Kept as a named export so tests and other camera
   overlays use exactly the same convention. */
export function mirroredNdc(x, y) {
    return { x: (1 - finite(x)) * 2 - 1, y: -(finite(y) * 2 - 1) };
}
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const _basis = new Matrix4();
const _targetQuat = new Quaternion();
const _xAxis = new Vector3();
const _yAxis = new Vector3();
const _zAxis = new Vector3();
const _wrist = new Vector3();
const _middleMcp = new Vector3();
const _indexMcp = new Vector3();
const _pinkyMcp = new Vector3();
const _tmp = new Vector3();
function setVec(target, point, fallback) {
    if (!point)
        return target.copy(fallback);
    target.set(finite(point.x), finite(point.y), finite(point.z));
    return target.lengthSq() > 1e-10 ? target : target.copy(fallback);
}
/* Orientation:
   y = wrist -> middle MCP (finger direction)
   x = index MCP -> pinky MCP (across the knuckles)
   z = x cross y; x is re-orthogonalised from y cross z.
   The resulting matrix is a clean right-handed frame, and the quaternion is
   shared with the browser loop so no Vector3/Quaternion is allocated per
   frame. */
export function quaternionFromWorld(worldLandmarks, target = new Quaternion()) {
    const wrist = worldLandmarks?.[0];
    const middleMcp = worldLandmarks?.[9];
    const indexMcp = worldLandmarks?.[5];
    const pinkyMcp = worldLandmarks?.[17];
    if (!wrist || !middleMcp || !indexMcp || !pinkyMcp)
        return target.identity();
    setVec(_wrist, wrist, _wrist.set(0, 0, 0));
    setVec(_middleMcp, middleMcp, _middleMcp.copy(_wrist).add(_yAxis.set(0, 1, 0)));
    setVec(_indexMcp, indexMcp, _indexMcp.copy(_wrist).add(_xAxis.set(1, 0, 0)));
    setVec(_pinkyMcp, pinkyMcp, _pinkyMcp.copy(_wrist).add(_xAxis.set(-1, 0, 0)));
    _yAxis.copy(_middleMcp).sub(_wrist);
    _xAxis.copy(_pinkyMcp).sub(_indexMcp);
    if (_yAxis.lengthSq() < 1e-8 || _xAxis.lengthSq() < 1e-8)
        return target.identity();
    _yAxis.normalize();
    _xAxis.normalize();
    _zAxis.crossVectors(_xAxis, _yAxis);
    if (_zAxis.lengthSq() < 1e-8)
        return target.identity();
    _zAxis.normalize();
    _tmp.crossVectors(_yAxis, _zAxis).normalize();
    _basis.makeBasis(_tmp, _yAxis, _zAxis);
    return target.setFromRotationMatrix(_basis);
}
export class HandFilter {
    landmarks;
    pinch;
    quaternion = new Quaternion();
    frame;
    midpoint = { x: 0, y: 0, z: 0 };
    lastTime = 0;
    seeded = false;
    quatSeeded = false;
    smoothing;
    constructor(options = {}) {
        this.landmarks = new LandmarkFilter(options);
        this.pinch = new PinchHysteresis(options);
        this.smoothing = clamp(finite(options.quaternionSmoothing, HAND_FILTER_DEFAULTS.quaternionSmoothing), 0.01, 1);
        this.frame = {
            valid: false,
            landmarks: this.landmarks.pose,
            pinchRatio: 9,
            palmScale: 0.01,
            pinching: false,
            pinchStarted: false,
            pinchReleased: false,
            midpoint: this.midpoint,
            ndcX: 0,
            ndcY: 0,
            quaternion: this.quaternion,
        };
    }
    reset(landmarks, worldLandmarks) {
        this.lastTime = 0;
        this.seeded = false;
        this.quatSeeded = false;
        this.pinch.reset();
        this.landmarks.reset(landmarks);
        this.quaternion.identity();
        this.frame.valid = false;
        this.frame.pinching = false;
        this.frame.pinchStarted = false;
        this.frame.pinchReleased = false;
        this.frame.pinchRatio = 9;
        this.update(landmarks, worldLandmarks, 0);
        return this.frame;
    }
    update(landmarks, worldLandmarks, nowMs = 0) {
        const now = finite(nowMs);
        const dt = this.lastTime > 0 && now > this.lastTime ? (now - this.lastTime) / 1000 : 1 / 60;
        this.lastTime = now || this.lastTime;
        if (!this.seeded) {
            this.landmarks.reset(landmarks);
            this.seeded = true;
        }
        const pose = this.landmarks.filter(landmarks, dt);
        const thumb = pose[4];
        const index = pose[8];
        const wrist = pose[0];
        const middleMcp = pose[9];
        const palmScale = Math.max(distance(wrist, middleMcp), 0.01);
        const pinchRatio = distance(thumb, index) / palmScale;
        this.midpoint.x = (thumb.x + index.x) * 0.5;
        this.midpoint.y = (thumb.y + index.y) * 0.5;
        this.midpoint.z = (thumb.z + index.z) * 0.5;
        const pinching = this.pinch.update(pinchRatio, now);
        this.frame.valid = palmScale > 0.011;
        this.frame.pinchRatio = pinchRatio;
        this.frame.palmScale = palmScale;
        this.frame.pinching = pinching;
        this.frame.pinchStarted = this.pinch.pinchStarted;
        this.frame.pinchReleased = this.pinch.pinchReleased;
        this.frame.ndcX = (1 - this.midpoint.x) * 2 - 1;
        this.frame.ndcY = -(this.midpoint.y * 2 - 1);
        quaternionFromWorld(worldLandmarks, _targetQuat);
        if (!this.quatSeeded) {
            this.quaternion.copy(_targetQuat);
            this.quatSeeded = true;
        }
        else {
            this.quaternion.slerp(_targetQuat, this.smoothing);
        }
        return this.frame;
    }
}
