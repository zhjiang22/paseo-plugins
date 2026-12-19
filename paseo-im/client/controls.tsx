import { useState } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Pressable, Text } from "react-native";

type Theme = PluginSurfaceProps["theme"];

/** Small host-consistent button for feedback bars and confirmation panels. */
export function PushButton({
  theme,
  label,
  onPress,
  disabled = false,
  variant = "secondary",
  accessibilityLabel,
  minWidth,
}: {
  theme: Theme;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: "primary" | "secondary" | "danger";
  accessibilityLabel?: string;
  minWidth?: number;
}) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const primary = variant === "primary";
  const danger = variant === "danger";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        minHeight: 44,
        minWidth,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: focused ? 2 : 1,
        borderColor: danger
          ? theme.colors.statusDanger
          : primary || focused
            ? theme.colors.accent
            : theme.colors.border,
        backgroundColor: primary
          ? theme.colors.accent
          : hovered || pressed
            ? theme.colors.surface1
            : "transparent",
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}
    >
      <Text
        style={{
          color: primary
            ? theme.colors.accentForeground
            : danger
              ? theme.colors.statusDanger
              : theme.colors.foreground,
          fontWeight: 600,
          fontSize: 14,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
