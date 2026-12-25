/* Public Stark tracking surface. The implementation lives in the tested
   precision-filter module so the app and Node tests share one code path. */

export {
  LANDMARK_COUNT, GESTURES, DEFAULT_ONE_EURO, DEFAULT_GESTURE,
  smoothingAlpha, OneEuroFilter, createLandmarkFilter,
  distance, palmScale, createFeatureBuffer, handFeaturesInto, handFeatures,
  GestureStateMachine, createPoseInterpolator,
  KineticInertia, Spring, Spring3D, TossDetector, BimanualExplode,
} from "./precision-filter.js";
