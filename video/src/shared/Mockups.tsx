import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { AI_TOOLS, AiToolId, COLORS, FONTS, TOOL_ORDER } from "./brand";
import { AiBrandIcon, MirrorMixLogo } from "./Icons";

export const PhoneMockup: React.FC<{
  theme: "dark" | "light";
  activeTool: AiToolId;
  statusText?: string;
  alertBanner?: string;
  showTyping?: boolean;
  tapProgress?: number;
  width?: number;
  height?: number;
  showSentBubble?: boolean;
  replyVisible?: boolean;
  customPrompt?: string;
  customReply?: string;
}> = ({
  theme,
  activeTool,
  statusText = "直连本机桌面端 · Online",
  alertBanner,
  showTyping = false,
  tapProgress = 0,
  width = 500,
  height = 880,
  showSentBubble = true,
  replyVisible = true,
  customPrompt,
  customReply,
}) => {
  const c = COLORS[theme];
  const tool = AI_TOOLS[activeTool];
  const frame = useCurrentFrame();

  const pulseOpacity = 0.55 + 0.45 * Math.sin(frame * 0.25);

  return (
    <div
      style={{
        width,
        height,
        borderRadius: 56,
        background: theme === "dark" ? "#0d1118" : "#1d222b",
        padding: 14,
        boxShadow:
          theme === "dark"
            ? "0 40px 100px rgba(0,0,0,0.75), 0 0 0 2px rgba(255,255,255,0.12), inset 0 0 0 1px rgba(255,255,255,0.06)"
            : "0 36px 90px rgba(15, 30, 45, 0.24), 0 0 0 2px rgba(24,28,36,0.15)",
        position: "relative",
        fontFamily: FONTS.sans,
      }}
    >
      {/* Screen */}
      <div
        style={{
          width: "100%",
          height: "100%",
          borderRadius: 44,
          background: c.page,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          position: "relative",
        }}
      >
        {/* Status bar + Dynamic Island */}
        <div
          style={{
            height: 52,
            background: c.bar,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "0 26px",
            position: "relative",
            borderBottom: `1px solid ${c.line}`,
          }}
        >
          <span style={{ color: c.ink, fontSize: 16, fontWeight: 700 }}>
            21:42
          </span>
          <div
            style={{
              width: 112,
              height: 28,
              borderRadius: 14,
              background: "#05070a",
              position: "absolute",
              left: "50%",
              transform: "translateX(-50%)",
            }}
          />
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                background: c.signal,
                opacity: pulseOpacity,
                boxShadow: `0 0 10px ${c.signal}`,
              }}
            />
            <span style={{ color: c.muted, fontSize: 13, fontWeight: 600 }}>
              5G
            </span>
          </div>
        </div>

        {/* App Header */}
        <div
          style={{
            padding: "16px 20px",
            background: c.surface,
            borderBottom: `1px solid ${c.line}`,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <MirrorMixLogo size={34} />
            <div>
              <div
                style={{
                  color: c.ink,
                  fontSize: 19,
                  fontWeight: 800,
                  letterSpacing: "-0.01em",
                }}
              >
                MirrorMixCloud
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  marginTop: 2,
                }}
              >
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background: c.signal,
                    display: "inline-block",
                  }}
                />
                <span style={{ color: c.signal, fontSize: 13, fontWeight: 600 }}>
                  {statusText}
                </span>
              </div>
            </div>
          </div>
          <div
            style={{
              padding: "6px 12px",
              borderRadius: 999,
              background: c.signalSoft,
              color: c.signal,
              fontSize: 13,
              fontWeight: 700,
            }}
          >
            4 AI 在线
          </div>
        </div>

        {/* Main body: Left AI Tool Rail + Right Conversation */}
        <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
          {/* Far-left narrow AI tool panel (MirrorMixCloud signature layout) */}
          <div
            style={{
              width: 78,
              background: c.bar,
              borderRight: `1px solid ${c.line}`,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              padding: "18px 0",
              gap: 16,
            }}
          >
            {TOOL_ORDER.map((id) => {
              const isSelected = id === activeTool;
              const meta = AI_TOOLS[id];
              return (
                <div
                  key={id}
                  style={{
                    width: 54,
                    height: 54,
                    borderRadius: 16,
                    background: isSelected
                      ? c.signalSoft
                      : theme === "dark"
                        ? "rgba(255,255,255,0.04)"
                        : "rgba(24,28,36,0.05)",
                    border: isSelected
                      ? `2px solid ${c.signal}`
                      : `1px solid transparent`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    position: "relative",
                    boxShadow: isSelected ? `0 0 20px ${c.signalGlow}` : "none",
                  }}
                >
                  <AiBrandIcon
                    tool={id}
                    size={28}
                    color={isSelected ? meta.brandColor : c.muted}
                  />
                  {/* Online green dot */}
                  <div
                    style={{
                      position: "absolute",
                      right: 5,
                      bottom: 5,
                      width: 9,
                      height: 9,
                      borderRadius: "50%",
                      background: isSelected ? c.signal : "#4b5563",
                      border: `2px solid ${c.bar}`,
                    }}
                  />
                </div>
              );
            })}
          </div>

          {/* Right Conversation Stream */}
          <div
            style={{
              flex: 1,
              padding: "18px 18px 14px",
              display: "flex",
              flexDirection: "column",
              gap: 14,
              position: "relative",
            }}
          >
            {/* Active tool header pill */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 14px",
                borderRadius: 14,
                background: c.surface,
                border: `1px solid ${c.line}`,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <AiBrandIcon tool={activeTool} size={22} color={tool.brandColor} />
                <div>
                  <div style={{ color: c.ink, fontSize: 16, fontWeight: 700 }}>
                    {tool.name}
                  </div>
                  <div style={{ color: c.muted, fontSize: 12 }}>
                    {tool.sessionTitle}
                  </div>
                </div>
              </div>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: c.signal,
                  background: c.signalSoft,
                  padding: "4px 8px",
                  borderRadius: 8,
                }}
              >
                桌面同步
              </span>
            </div>

            {/* Optional Amber "Needs confirmation" banner */}
            {alertBanner && (
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: 14,
                  background: c.amberSoft,
                  border: `1.5px solid ${c.amber}`,
                  color: c.amber,
                  fontSize: 14,
                  fontWeight: 700,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <span>⚡ {alertBanner}</span>
                <span
                  style={{
                    background: c.amber,
                    color: "#111",
                    padding: "4px 10px",
                    borderRadius: 8,
                    fontSize: 12,
                  }}
                >
                  允许继续
                </span>
              </div>
            )}

            {/* User message bubble */}
            {showSentBubble && (
              <div
                style={{
                  alignSelf: "flex-end",
                  maxWidth: "88%",
                  padding: "13px 16px",
                  borderRadius: "18px 18px 4px 18px",
                  background: c.signal,
                  color: theme === "dark" ? "#06211d" : "#ffffff",
                  fontSize: 16,
                  fontWeight: 700,
                  lineHeight: 1.45,
                  boxShadow: `0 6px 20px ${c.signalGlow}`,
                }}
              >
                {customPrompt ?? tool.promptSnippet}
              </div>
            )}

            {/* AI Reply bubble */}
            {replyVisible && (
              <div
                style={{
                  alignSelf: "flex-start",
                  maxWidth: "94%",
                  padding: "14px 16px",
                  borderRadius: "18px 18px 18px 4px",
                  background: c.surface,
                  border: `1px solid ${c.line}`,
                  color: c.ink,
                  fontSize: 15,
                  lineHeight: 1.5,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    marginBottom: 8,
                  }}
                >
                  <AiBrandIcon tool={activeTool} size={16} color={tool.brandColor} />
                  <span style={{ color: c.muted, fontSize: 12, fontWeight: 700 }}>
                    {tool.desktopLabel}
                  </span>
                </div>
                <div style={{ fontWeight: 600 }}>
                  {customReply ?? tool.replySnippet}
                </div>
                {showTyping && (
                  <div
                    style={{
                      marginTop: 10,
                      padding: "8px 10px",
                      borderRadius: 10,
                      background: theme === "dark" ? "#0f131a" : "#eef2f5",
                      fontFamily: FONTS.mono,
                      fontSize: 12,
                      color: c.signal,
                    }}
                  >
                    &gt; desktop-window.sync() · 0ms API cost
                  </div>
                )}
              </div>
            )}

            <div style={{ flex: 1 }} />

            {/* Mobile Composer Bar */}
            <div
              style={{
                padding: "10px 12px 10px 16px",
                borderRadius: 18,
                background: c.surface,
                border: `1.5px solid ${c.line}`,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                position: "relative",
              }}
            >
              <span style={{ color: c.muted, fontSize: 15 }}>
                向 {tool.shortName} 桌面端发送指令...
              </span>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 12,
                  background: c.signal,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: theme === "dark" ? "#05201c" : "#ffffff",
                  fontSize: 18,
                  fontWeight: 900,
                }}
              >
                ↑
              </div>

              {/* Touch Ripple Indicator when mobile sends command */}
              {tapProgress > 0 && tapProgress < 1 && (
                <div
                  style={{
                    position: "absolute",
                    right: 10,
                    top: "50%",
                    width: 44 + tapProgress * 70,
                    height: 44 + tapProgress * 70,
                    borderRadius: "50%",
                    border: `3px solid ${c.signal}`,
                    transform: "translate(25%, -50%)",
                    opacity: 1 - tapProgress,
                    pointerEvents: "none",
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const DesktopWindowCard: React.FC<{
  tool: AiToolId;
  theme: "dark" | "light";
  active?: boolean;
  waiting?: boolean;
  progress?: number;
  width?: number;
  statusNote?: string;
}> = ({
  tool,
  theme,
  active = false,
  waiting = false,
  progress = 0.7,
  width = 300,
  statusNote,
}) => {
  const c = COLORS[theme];
  const meta = AI_TOOLS[tool];
  const borderColor = waiting
    ? c.amber
    : active
      ? c.signal
      : c.line;

  return (
    <div
      style={{
        width,
        borderRadius: 20,
        background: c.surface,
        border: `2px solid ${borderColor}`,
        boxShadow: active
          ? `0 20px 50px rgba(0,0,0,0.45), 0 0 32px ${c.signalGlow}`
          : waiting
            ? `0 18px 44px rgba(0,0,0,0.4), 0 0 26px rgba(226, 166, 90, 0.35)`
            : "0 16px 36px rgba(0,0,0,0.28)",
        overflow: "hidden",
        fontFamily: FONTS.sans,
      }}
    >
      {/* Window chrome */}
      <div
        style={{
          padding: "10px 14px",
          background: c.rail,
          borderBottom: `1px solid ${c.line}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <AiBrandIcon tool={tool} size={18} color={meta.brandColor} />
          <span style={{ color: c.ink, fontSize: 15, fontWeight: 700 }}>
            {meta.name}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span
            style={{
              width: 9,
              height: 9,
              borderRadius: "50%",
              background: waiting ? c.amber : active ? c.signal : c.muted,
              boxShadow: active ? `0 0 10px ${c.signal}` : "none",
            }}
          />
          <span
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: waiting ? c.amber : active ? c.signal : c.muted,
            }}
          >
            {statusNote ?? (waiting ? "等你确认" : active ? "执行中" : "已连接")}
          </span>
        </div>
      </div>

      {/* Body */}
      <div style={{ padding: "14px 16px" }}>
        <div
          style={{
            color: c.ink,
            fontSize: 15,
            fontWeight: 700,
            marginBottom: 8,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {meta.sessionTitle}
        </div>
        <div
          style={{
            color: c.muted,
            fontSize: 13,
            lineHeight: 1.45,
            marginBottom: 12,
          }}
        >
          {waiting ? "卡在确认步骤：是否应用补丁？" : meta.replySnippet}
        </div>
        {/* Progress bar */}
        <div
          style={{
            height: 6,
            borderRadius: 99,
            background: theme === "dark" ? "rgba(255,255,255,0.08)" : "#e5eaee",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              width: `${Math.round(Math.max(0.08, Math.min(1, progress)) * 100)}%`,
              borderRadius: 99,
              background: waiting ? c.amber : c.signal,
            }}
          />
        </div>
      </div>
    </div>
  );
};

export const SubtitleBar: React.FC<{
  text: string;
  theme: "dark" | "light";
  accent?: string;
  bottom?: number;
}> = ({ text, theme, accent, bottom = 155 }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({
    frame,
    fps,
    config: { damping: 16, stiffness: 220 },
  });
  const y = interpolate(enter, [0, 1], [18, 0]);
  const c = COLORS[theme];

  return (
    <div
      style={{
        position: "absolute",
        left: 64,
        right: 64,
        bottom,
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
        transform: `translateY(${y}px)`,
        opacity: enter,
      }}
    >
      <div
        style={{
          padding: "16px 28px",
          borderRadius: 20,
          background:
            theme === "dark"
              ? "rgba(11, 14, 20, 0.86)"
              : "rgba(24, 28, 36, 0.88)",
          border: `1.5px solid ${accent ?? c.signal}`,
          boxShadow: "0 14px 36px rgba(0,0,0,0.38)",
          color: "#f8fafc",
          fontSize: 34,
          fontWeight: 800,
          lineHeight: 1.38,
          textAlign: "center",
          fontFamily: FONTS.sans,
          letterSpacing: "0.01em",
        }}
      >
        {text}
      </div>
    </div>
  );
};
