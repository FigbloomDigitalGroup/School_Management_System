import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { qrDrawing } from "./qrPath";
import { themedStyles } from "./ThemeContext";

/**
 * A QR code is dark modules on a light ground in both schemes, on purpose: scanners do not read an inverted one, so
 * the paper is white and the ink near-black even on a dark page (the same as the web's QrCodeSvg).
 */
const PAPER = "#ffffff";
const INK = "#111827";

/**
 * Draws a QR code with react-native-svg from the shared zero-dependency encoder (packages/shared/src/api/qrCode.ts), with the
 * four-module quiet zone a scanner needs. When the text is too long for the encoder it draws `fallback` instead (nothing by
 * default): the setup key is always on screen as well.
 */
export function QrCode({ value, label, size = 208, fallback = null }: { value: string; label: string; size?: number; fallback?: ReactNode }) {
  const styles = useStyles();
  const drawing = useMemo(() => qrDrawing(value), [value]);
  if (!drawing) return <>{fallback}</>;
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} testID="qr-code" style={[styles.frame, { width: size, height: size }]}>
      <Svg width={size} height={size} viewBox={`0 0 ${drawing.viewBoxSize} ${drawing.viewBoxSize}`} shapeRendering="crispEdges">
        <Rect width={drawing.viewBoxSize} height={drawing.viewBoxSize} fill={PAPER} />
        <Path d={drawing.d} fill={INK} />
      </Svg>
    </View>
  );
}

const useStyles = themedStyles(({ t }) => ({
  frame: { borderRadius: t.radius.lg, borderWidth: 1, borderColor: t.appSurface.line, backgroundColor: PAPER, overflow: "hidden" },
}));
