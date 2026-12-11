import React from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { VO_DURATIONS, secToFrames } from "../audioTiming";
import { AI_TOOLS, AiToolId, COLORS, FONTS, TOOL_ORDER } from "../shared/brand";
import { AiBrandIcon, MirrorMixLogo } from "../shared/Icons";
import { PhoneMockup, SubtitleBar } from "../shared/Mockups";

const c = COLORS.light;

export const getScheme2Timing = () => {
  const s1 = secToFrames(VO_DURATIONS.s2_01) + 24;
  const s2 = secToFrames(VO_DURATIONS.s2_02) + 24;
  const s3 = secToFrames(VO_DURATIONS.s2_03) + 24;
  const s4 = secToFrames(VO_DURATIONS.s2_04) + 38;
  return {
    s1Start: 0,
    s1Dur: s1,
    s2Start: s1,
    s2Dur: s2,
    s3Start: s1 + s2,
    s3Dur: s3,
    s4Start: s1 + s2 + s3,
    s4Dur: s4,
    total: s1 + s2 + s3 + s4,
  };
};

const EditorialPaperBg: React.FC = () => {
  return (
    <AbsoluteFill
      style={{
        background: `linear-gradient(175deg, #f9fbfc 0%, ${c.bg} 55%, #e8f1f0 100%)`,
      }}
    >
      <div
        style={{
          position: "absolute",
          right: -180,
          top: -120,
          width: 680,
          height: 680,
          borderRadius: "50%",
          background:
            "radial-gradient(circle, rgba(15,122,105,0.12) 0%, transparent 70%)",
        }}
      />
      <div
        style={{
          position: "absolute",
          left: -160,
          bottom: 120,
          width: 620,
          height: 620,
          borderRadius: "50%",
          background:
            "radial-gradient(circle, rgba(15,122,105,0.09) 0%, transparent 70%)",
        }}
      />
    </AbsoluteFill>
  );
};

// Beat 1: Magazine cover hook
const Scene1EditorialCover: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const headerIn = spring({ frame, fps, config: { damping: 18, stiffness: 140 } });

  return (
    <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
      <EditorialPaperBg />

      <div
        style={{
          position: "absolute",
          top: 170,
          left: 76,
          right: 76,
          opacity: headerIn,
          transform: `translateY(${interpolate(headerIn, [0, 1], [32, 0])}px)`,
        }}
      >
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 12,
            padding: "10px 20px",
            borderRadius: 999,
            background: "#ffffff",
            border: `1.5px solid ${c.line}`,
            boxShadow: "0 8px 24px rgba(15,30,45,0.06)",
            marginBottom: 42,
          }}
        >
          <MirrorMixLogo size={26} />
          <span
            style={{
              color: c.signal,
              fontSize: 22,
              fontWeight: 800,
              letterSpacing: "0.08em",
            }}
          >
            AI EFFICIENCY · 桌面美学
          </span>
        </div>

        <div
          style={{
            fontSize: 78,
            fontWeight: 900,
            color: c.ink,
            lineHeight: 1.24,
            letterSpacing: "-0.02em",
            marginBottom: 30,
          }}
        >
          把 Claude、Codex、
          <br />
          Cursor 全装进手机
          <br />
          <span style={{ color: c.signal }}>是什么体验？</span>
        </div>

        <div
          style={{
            fontSize: 32,
            color: c.muted,
            fontWeight: 500,
            lineHeight: 1.5,
          }}
        >
          一个极简移动端工作台，优雅操控你的多款本机 AI 桌面端。
        </div>
      </div>

      {/* 4 Minimal Floating Tool Cards */}
      <div
        style={{
          position: "absolute",
          left: 76,
          right: 76,
          bottom: 300,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 24,
        }}
      >
        {TOOL_ORDER.map((id, i) => {
          const p = spring({
            frame: Math.max(0, frame - 14 - i * 7),
            fps,
            config: { damping: 16, stiffness: 170 },
          });
          const floatY = Math.sin((frame + i * 18) * 0.08) * 6;
          return (
            <div
              key={id}
              style={{
                padding: "28px 26px",
                borderRadius: 28,
                background: "rgba(255,255,255,0.92)",
                border: `1.5px solid ${c.line}`,
                boxShadow: "0 18px 42px rgba(20, 35, 50, 0.08)",
                transform: `translateY(${interpolate(p, [0, 1], [40, 0]) + floatY}px)`,
                opacity: p,
                display: "flex",
                alignItems: "center",
                gap: 18,
              }}
            >
              <div
                style={{
                  width: 64,
                  height: 64,
                  borderRadius: 20,
                  background: c.bg,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <AiBrandIcon tool={id} size={34} color={AI_TOOLS[id].brandColor} />
              </div>
              <div>
                <div style={{ color: c.ink, fontSize: 28, fontWeight: 800 }}>
                  {AI_TOOLS[id].shortName}
                </div>
                <div style={{ color: c.signal, fontSize: 19, fontWeight: 600 }}>
                  桌面端已就绪
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

// Beat 2: Before / After clean comparison
const Scene2BeforeAfter: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const beforeIn = spring({ frame, fps, config: { damping: 18, stiffness: 160 } });
  const afterIn = spring({
    frame: Math.max(0, frame - 102),
    fps,
    config: { damping: 15, stiffness: 140 },
  });

  return (
    <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
      <EditorialPaperBg />

      <div
        style={{
          position: "absolute",
          top: 150,
          left: 72,
          right: 72,
        }}
      >
        {/* BEFORE Card */}
        <div
          style={{
            padding: "36px 38px",
            borderRadius: 32,
            background: "rgba(228, 235, 238, 0.85)",
            border: `1.5px solid ${c.line}`,
            opacity: interpolate(afterIn, [0, 1], [beforeIn, 0.55]),
            transform: `scale(${interpolate(afterIn, [0, 1], [1, 0.94])})`,
            marginBottom: 32,
          }}
        >
          <div
            style={{
              display: "inline-block",
              padding: "6px 16px",
              borderRadius: 99,
              background: "#cfd9de",
              color: c.muted,
              fontSize: 20,
              fontWeight: 800,
              marginBottom: 18,
            }}
          >
            BEFORE · 以前
          </div>
          <div
            style={{
              fontSize: 46,
              fontWeight: 900,
              color: c.ink,
              marginBottom: 18,
            }}
          >
            守在电脑前，来回切 4 个窗口
          </div>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
            {TOOL_ORDER.map((id) => (
              <div
                key={id}
                style={{
                  padding: "12px 18px",
                  borderRadius: 14,
                  background: "rgba(255,255,255,0.65)",
                  color: c.muted,
                  fontSize: 22,
                  fontWeight: 700,
                  textDecoration: "line-through",
                }}
              >
                {AI_TOOLS[id].name} 窗口
              </div>
            ))}
          </div>
        </div>

        {/* AFTER Card */}
        <div
          style={{
            padding: "44px 40px",
            borderRadius: 36,
            background: "#ffffff",
            border: `2.5px solid ${c.signal}`,
            boxShadow: "0 30px 80px rgba(15, 122, 105, 0.16)",
            opacity: afterIn,
            transform: `translateY(${interpolate(afterIn, [0, 1], [80, 0])}px)`,
          }}
        >
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 10,
              padding: "8px 18px",
              borderRadius: 99,
              background: c.signalSoft,
              color: c.signal,
              fontSize: 22,
              fontWeight: 800,
              marginBottom: 22,
            }}
          >
            <span>✨ AFTER · 现在</span>
          </div>
          <div
            style={{
              fontSize: 52,
              fontWeight: 900,
              color: c.ink,
              lineHeight: 1.25,
              marginBottom: 28,
            }}
          >
            手机里一个极简会话台
            <br />
            <span style={{ color: c.signal }}>所有 AI 排排坐</span>
          </div>

          {/* Unified minimal rail showcase */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "24px 28px",
              borderRadius: 24,
              background: c.bg,
              border: `1.5px solid ${c.line}`,
            }}
          >
            {TOOL_ORDER.map((id, i) => {
              const pop = spring({
                frame: Math.max(0, frame - 112 - i * 6),
                fps,
                config: { damping: 14, stiffness: 200 },
              });
              return (
                <div
                  key={id}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 10,
                    transform: `scale(${pop})`,
                  }}
                >
                  <div
                    style={{
                      width: 84,
                      height: 84,
                      borderRadius: 22,
                      background: "#ffffff",
                      border: `2px solid ${i === 0 ? c.signal : c.line}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      boxShadow: "0 10px 24px rgba(15,30,45,0.08)",
                    }}
                  >
                    <AiBrandIcon
                      tool={id}
                      size={40}
                      color={AI_TOOLS[id].brandColor}
                    />
                  </div>
                  <span style={{ color: c.ink, fontSize: 20, fontWeight: 700 }}>
                    {AI_TOOLS[id].shortName}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <SubtitleBar
        theme="light"
        text="以前来回切窗口，现在所有 AI 排排坐"
      />
    </AbsoluteFill>
  );
};

// Beat 3: Serene Mobile Control + Floating Desktop Status Bubbles
const Scene3SereneControl: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const cycle = Math.floor(frame / 58) % 3;
  const activeTool: AiToolId = (["claude", "cursor", "codex"] as AiToolId[])[cycle];
  const localF = frame % 58;
  const tap = interpolate(localF, [6, 26], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const phoneIn = spring({ frame, fps, config: { damping: 16, stiffness: 140 } });

  const pills: Array<{ tool: AiToolId; status: string; amber?: boolean }> = [
    { tool: "claude", status: "运行中 · 重构鉴权" },
    { tool: "cursor", status: "已同步 · 布局完成 ✓" },
    { tool: "codex", status: "等你确认 · 索引优化", amber: true },
  ];

  return (
    <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
      <EditorialPaperBg />

      {/* Top Desktop Status Bubbles */}
      <div
        style={{
          position: "absolute",
          top: 120,
          left: 60,
          right: 60,
          display: "flex",
          flexDirection: "column",
          gap: 16,
          alignItems: "center",
        }}
      >
        <div
          style={{
            color: c.muted,
            fontSize: 24,
            fontWeight: 700,
            letterSpacing: "0.06em",
            marginBottom: 4,
          }}
        >
          本机桌面端实时状态
        </div>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: 14,
          }}
        >
          {pills.map((pill) => {
            const isActive = pill.tool === activeTool;
            return (
              <div
                key={pill.tool}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  padding: "14px 22px",
                  borderRadius: 999,
                  background: isActive ? "#ffffff" : "rgba(255,255,255,0.72)",
                  border: `2px solid ${
                    isActive ? c.signal : pill.amber ? c.amber : c.line
                  }`,
                  boxShadow: isActive
                    ? "0 14px 32px rgba(15,122,105,0.18)"
                    : "0 6px 18px rgba(15,30,45,0.06)",
                  transform: `scale(${isActive ? 1.06 : 0.96})`,
                }}
              >
                <AiBrandIcon
                  tool={pill.tool}
                  size={24}
                  color={AI_TOOLS[pill.tool].brandColor}
                />
                <span style={{ color: c.ink, fontSize: 22, fontWeight: 800 }}>
                  {AI_TOOLS[pill.tool].shortName}
                </span>
                <span
                  style={{
                    color: pill.amber ? c.amber : c.signal,
                    fontSize: 20,
                    fontWeight: 700,
                  }}
                >
                  {pill.status}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Centered Light-Mode Phone */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: 410,
          transform: `translate(-50%, ${interpolate(phoneIn, [0, 1], [120, 0])}px)`,
          opacity: phoneIn,
        }}
      >
        <PhoneMockup
          theme="light"
          activeTool={activeTool}
          width={590}
          height={1020}
          tapProgress={tap}
          showTyping
        />
      </div>

      <SubtitleBar
        theme="light"
        text="人离开电脑，也能随时切工具、发指令"
      />
    </AbsoluteFill>
  );
};

// Beat 4: Clean Editorial Poster Closing
const Scene4Poster: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const cardIn = spring({ frame, fps, config: { damping: 16, stiffness: 140 } });
  const tags = ["多 AI 聚合", "手机控桌面", "直连本机零 API 费"];

  return (
    <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
      <EditorialPaperBg />

      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: "0 76px",
        }}
      >
        <div
          style={{
            width: "100%",
            padding: "76px 56px",
            borderRadius: 44,
            background: "rgba(255,255,255,0.94)",
            border: `2px solid ${c.line}`,
            boxShadow: "0 36px 96px rgba(15, 45, 40, 0.12)",
            textAlign: "center",
            opacity: cardIn,
            transform: `scale(${interpolate(cardIn, [0, 1], [0.92, 1])})`,
          }}
        >
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 34 }}>
            <MirrorMixLogo size={136} />
          </div>

          <div
            style={{
              fontSize: 72,
              fontWeight: 900,
              color: c.ink,
              letterSpacing: "-0.02em",
              marginBottom: 18,
            }}
          >
            MirrorMixCloud
          </div>

          <div
            style={{
              fontSize: 38,
              fontWeight: 700,
              color: c.signal,
              marginBottom: 46,
            }}
          >
            让效率，跟得上你的节奏
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "center",
              flexWrap: "wrap",
              gap: 16,
              marginBottom: 44,
            }}
          >
            {tags.map((tag, i) => {
              const p = spring({
                frame: Math.max(0, frame - 12 - i * 8),
                fps,
                config: { damping: 15, stiffness: 180 },
              });
              return (
                <div
                  key={tag}
                  style={{
                    padding: "14px 26px",
                    borderRadius: 999,
                    background: c.signalSoft,
                    color: c.signal,
                    fontSize: 26,
                    fontWeight: 800,
                    transform: `scale(${p})`,
                  }}
                >
                  {tag}
                </div>
              );
            })}
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "center",
              gap: 28,
              paddingTop: 28,
              borderTop: `1.5px solid ${c.line}`,
            }}
          >
            {TOOL_ORDER.map((id) => (
              <AiBrandIcon
                key={id}
                tool={id}
                size={36}
                color={AI_TOOLS[id].brandColor}
              />
            ))}
          </div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

export const Scheme2MinimalEditorial: React.FC = () => {
  const t = getScheme2Timing();

  return (
    <AbsoluteFill style={{ background: c.bg }}>
      <Audio src={staticFile("audio/bgm-minimal.mp3")} volume={0.24} />

      <Sequence from={t.s1Start + 6}>
        <Audio src={staticFile("audio/vo-s2_01.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s2Start + 6}>
        <Audio src={staticFile("audio/vo-s2_02.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s3Start + 6}>
        <Audio src={staticFile("audio/vo-s2_03.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s4Start + 6}>
        <Audio src={staticFile("audio/vo-s2_04.mp3")} volume={1.0} />
      </Sequence>

      {/* Soft UI SFX */}
      <Sequence from={14}>
        <Audio src={staticFile("audio/sfx-pop.wav")} volume={0.45} />
      </Sequence>
      <Sequence from={28}>
        <Audio src={staticFile("audio/sfx-pop.wav")} volume={0.45} />
      </Sequence>
      <Sequence from={t.s2Start + 100}>
        <Audio src={staticFile("audio/sfx-whoosh.wav")} volume={0.45} />
      </Sequence>
      <Sequence from={t.s3Start + 8}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={t.s3Start + 66}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={t.s3Start + 124}>
        <Audio src={staticFile("audio/sfx-done.wav")} volume={0.5} />
      </Sequence>
      <Sequence from={t.s4Start}>
        <Audio src={staticFile("audio/sfx-done.wav")} volume={0.55} />
      </Sequence>

      <Sequence from={t.s1Start} durationInFrames={t.s1Dur}>
        <Scene1EditorialCover />
      </Sequence>
      <Sequence from={t.s2Start} durationInFrames={t.s2Dur}>
        <Scene2BeforeAfter />
      </Sequence>
      <Sequence from={t.s3Start} durationInFrames={t.s3Dur}>
        <Scene3SereneControl />
      </Sequence>
      <Sequence from={t.s4Start} durationInFrames={t.s4Dur}>
        <Scene4Poster />
      </Sequence>
    </AbsoluteFill>
  );
};
