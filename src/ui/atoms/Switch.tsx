import type { ButtonHTMLAttributes } from "react";
import "./Switch.css";

type Props = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "onChange" | "children" | "role" | "aria-checked"
> & {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name for the control ("Disable Chat", …). */
  label: string;
  /** Shows the disabled treatment while an async toggle is in flight. */
  busy?: boolean;
};

/** Small on/off switch (role="switch"). Toggles on click and on Space/Enter
 *  through the native button behavior. */
export function Switch({
  checked,
  onChange,
  label,
  busy,
  disabled,
  className,
  ...rest
}: Props) {
  const cls =
    `st-switch${checked ? " st-switch-on" : ""}${className ? ` ${className}` : ""}`;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={cls}
      disabled={disabled || busy}
      onClick={() => onChange(!checked)}
      {...rest}
    >
      <span className="st-switch-thumb" aria-hidden />
    </button>
  );
}
