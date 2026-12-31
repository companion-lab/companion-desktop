import { useCallback, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ContextMenu, type MenuItem } from "../organisms/ContextMenu";
import { SlotOutlet, WidgetHost } from "../../plugins/slots";
import { getContextMenuItems, useRegistryVersion } from "../../plugins/registry";
import { avatarBus } from "../../avatar-bus";

type Props = {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  onContextMenuAction: (action: string) => void;
  /** Chat box visibility (shared "Hide chat box" pref). */
  hideChat: boolean;
};

const iconProps = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

const gearIcon = (
  <svg {...iconProps}>
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const inspectIcon = (
  <svg {...iconProps}>
    <circle cx="11" cy="11" r="8" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  </svg>
);

const closeIcon = (
  <svg {...iconProps}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const quitIcon = (
  <svg {...iconProps}>
    <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
    <line x1="12" y1="2" x2="12" y2="12" />
  </svg>
);

/**
 * Layout for a spawned VRM avatar window: the avatar backdrop, the
 * full-window drag/interaction canvas, and the chat panel with its
 * context-menu toggle (each window keeps its own chat session).
 */
export function AvatarWindowLayout({
  canvasRef,
  onContextMenuAction,
  hideChat,
}: Props) {
  useRegistryVersion(); // plugin contributions (chat menu item, chat panel) may arrive late
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);

  const onContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const closeCtxMenu = useCallback(() => setCtxMenu(null), []);

  const pluginItems: MenuItem[] = getContextMenuItems().map((item) => ({
    label: item.label,
    icon: item.icon,
    danger: item.danger,
    action: () => {
      closeCtxMenu();
      try {
        item.onSelect();
      } catch (e) {
        console.error("[plugins] context menu item failed:", item.id ?? item.label, e);
      }
    },
  }));

  const menuItems: MenuItem[] = [
    {
      label: "Settings…",
      icon: gearIcon,
      action: () => {
        closeCtxMenu();
        onContextMenuAction("settings");
      },
    },
    ...(import.meta.env.DEV
      ? [
          {
            label: "Inspect Element",
            icon: inspectIcon,
            action: () => {
              closeCtxMenu();
              onContextMenuAction("inspect");
            },
          },
        ]
      : []),
    ...pluginItems,
    { separator: true },
    {
      label: "Close Window",
      icon: closeIcon,
      action: () => {
        closeCtxMenu();
        void getCurrentWindow().close().catch(console.error);
      },
    },
    { separator: true },
    {
      label: "Quit",
      icon: quitIcon,
      danger: true,
      action: () => {
        closeCtxMenu();
        invoke("quit_app").catch(console.error);
      },
    },
  ];

  return (
    <>
      {/* VRM engine canvas (non-interactive pixel layer behind the
          interaction canvas). */}
      <SlotOutlet slot="main.backdrop" />
      <canvas
        ref={canvasRef as any}
        // Window dragging + the carry reaction are both owned by
        // initDragReact (ui/drag-react.ts), which listens on this same
        // canvas. Keeping startDragging there avoids a second pointerdown
        // handler / double native-drag invocation.
        onContextMenu={onContextMenu}
        style={{
          position: "fixed",
          inset: 0,
          width: "100%",
          height: "100%",
          background: "transparent",
          cursor: "grab",
        }}
      />
      <div style={hideChat ? { display: "none" } : undefined}>
        {/* The chat plugin overrides this target; the avatar callbacks are
            the only contract it needs. */}
        <WidgetHost
          targetId="chatPanel"
          onEmotion={(e: unknown) => avatarBus().setEmotion(e as string)}
          onMotion={(m: unknown) => avatarBus().triggerMotion(m as string)}
        />
      </div>
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={menuItems}
          onClose={closeCtxMenu}
        />
      )}
    </>
  );
}
