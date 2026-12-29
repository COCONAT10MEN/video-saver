import { useMemo } from 'react';
import { MaterialShapes, roundedPolygonToPath, type MaterialShapeName } from 'material-shapes-ts';

export type ShapeName =
  | 'Cookie12Sided'
  | 'Cookie9Sided'
  | 'Cookie6Sided'
  | 'SoftBurst'
  | 'Sunny'
  | 'Flower'
  | 'Clover4Leaf'
  | 'Circle'
  | 'Square';

interface ExpressiveShapeProps {
  name: ShapeName;
  size?: number;
  fill?: string;
  className?: string;
}

export function ExpressiveShape({ name, size = 48, fill = 'currentColor', className }: ExpressiveShapeProps) {
  const d = useMemo(() => {
    try {
      const poly = MaterialShapes.byName(name as MaterialShapeName);
      return roundedPolygonToPath(poly).toSvgPathData();
    } catch {
      return 'M0.5 0.04A0.46 0.46 0 1 0 0.5 0.96A0.46 0.46 0 1 0 0.5 0.04Z';
    }
  }, [name]);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1 1"
      className={className}
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path d={d} fill={fill} />
    </svg>
  );
}
