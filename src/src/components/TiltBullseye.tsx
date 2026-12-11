import type { ImuSnapshot } from '../vision/imuService';

export interface TiltBullseyeProps {
  imu: ImuSnapshot;
  onRequestPermission?: () => void;
}

const MAX_DOT_TRAVEL_PX = 16;

export function TiltBullseye({ imu, onRequestPermission }: TiltBullseyeProps) {
  if (imu.needsPermission && onRequestPermission) {
    return (
      <button
        type="button"
        className="tilt-permission-pill"
        onClick={onRequestPermission}
        title="Enable phone tilt level guide"
      >
        Enable level guide
      </button>
    );
  }

  if (!imu.available || !imu.hasOrientationData) {
    return null;
  }

  const cx = 24 + imu.offsetX * MAX_DOT_TRAVEL_PX;
  const cy = 24 + imu.offsetY * MAX_DOT_TRAVEL_PX;

  return (
    <div
      className={`tilt-bullseye ${imu.isLevel ? 'is-level' : ''}`}
      aria-label={
        imu.isLevel
          ? 'Camera is level with item'
          : `Tilt ${Math.round(imu.tiltDeg)} degrees`
      }
      title={
        imu.isLevel
          ? 'Level'
          : `Tilt ${Math.round(imu.tiltDeg)}° — hold parallel to item`
      }
    >
      <svg
        width="48"
        height="48"
        viewBox="0 0 48 48"
        aria-hidden="true"
        className="tilt-bullseye-svg"
      >
        <circle cx="24" cy="24" r="20" className="tilt-ring-outer" />
        <circle cx="24" cy="24" r="6" className="tilt-ring-inner" />
        <line x1="24" y1="2" x2="24" y2="10" className="tilt-crosshair" />
        <line x1="24" y1="38" x2="24" y2="46" className="tilt-crosshair" />
        <line x1="2" y1="24" x2="10" y2="24" className="tilt-crosshair" />
        <line x1="38" y1="24" x2="46" y2="24" className="tilt-crosshair" />
        <circle cx={cx} cy={cy} r="4.5" className="tilt-dot" />
      </svg>
    </div>
  );
}
