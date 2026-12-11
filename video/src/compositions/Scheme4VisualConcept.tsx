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
import { AI_TOOLS, COLORS, FONTS, TOOL_ORDER } from "../shared/brand";
import { AiBrandIcon, MirrorMixLogo } from "../shared/Icons";

const c = COLORS.dark;

export const SCHEME4_DURATION = 450; // 15s @ 30fps, pure audio-visual concept reel

const ObsidianCanvas: React.FC<{ intensity?: number }> = ({ intensity = 1 }) => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: "#05070b", overflow: "hidden" }}>
      {/* Fine tech dot matrix */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          backgroundImage:
            "radial-gradient(rgba(95,212,189,0.16) 1.5px, transparent 1.5px)",
          backgroundSize: "52px 52px",
          opacity: 0.35,
        }}
      />
      {/* Breathing core aura */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          width: 980,
          height: 980,
          borderRadius: "50%",
          transform: `translate(-50%, -50%) scale(${0.92 + 0.08 * Math.sin(frame * 0.08)})`,
          background: `radial-gradient(circle, rgba(95,212,189,${0.22 * intensity}) 0%, rgba(11,110,106,${0.1 * intensity}) 38%, transparent 72%)`,
        }}
      />
    </AbsoluteFill>
  );
};

// Pure motion-graphic storytelling across 4 seamless visual phases
const VisualConceptFlow: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  // Phase 1: 0-95 (4 isolated desktop AI nodes)
  // Phase 2: 95-215 (Convergence beams through MirrorMix hub into Phone)
  // Phase 3: 215-345 (Tap phone -> reverse mint pulse ignites all 4 desktop AIs)
  // Phase 4: 345-450 (Iconic Brand Lockup)

  const phase4Fade = interpolate(frame, [335, 360], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const outroIn = spring({
    frame: Math.max(0, frame - 348),
    fps,
    config: { damping: 16, stiffness: 130 },
  });

  const convergeProg = interpolate(frame, [95, 165], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const hubScale = spring({
    frame: Math.max(0, frame - 102),
    fps,
    config: { damping: 14, stiffness: 170 },
  });
  const phoneScale = spring({
    frame: Math.max(0, frame - 138),
    fps,
    config: { damping: 15, stiffness: 155 },
  });

  const tapFrame = Math.max(0, frame - 224);
  const tapRing = interpolate(tapFrame, [0, 26], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const reversePulse = interpolate(frame, [232, 286], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const allIgnited = frame >= 278;

  const nodeXs = [150, 410, 670, 930];
  const nodeY = 470;
  const hubY = 930;
  const phoneY = 1390;

  // Dynamic minimal caption per phase
  let captionEn = "FOUR DESKTOP AIs";
  let captionZh = "四个孤立的 AI 桌面端";
  if (frame >= 95 && frame < 215) {
    captionEn = "CONVERGED INTO ONE HUB";
    captionZh = "汇流归一 · 收进一部手机";
  } else if (frame >= 215) {
    captionEn = "ONE TAP · FULL DESKTOP CONTROL";
    captionZh = "手机轻点 · 同步唤醒全桌面";
  }

  return (
    <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
      <ObsidianCanvas intensity={allIgnited ? 1.45 : 0.9} />

      {/* Main kinetic diagram (Phases 1-3) */}
      <AbsoluteFill style={{ opacity: phase4Fade }}>
        {/* Minimal Top Typography */}
        <div
          style={{
            position: "absolute",
            top: 155,
            left: 64,
            right: 64,
            textAlign: "center",
          }}
        >
          <div
            style={{
              color: c.signal,
              fontSize: 24,
              fontWeight: 800,
              letterSpacing: "0.24em",
              marginBottom: 16,
            }}
          >
            {captionEn}
          </div>
          <div
            style={{
              color: "#ffffff",
              fontSize: 64,
              fontWeight: 900,
              letterSpacing: "0.02em",
            }}
          >
            {captionZh}
          </div>
        </div>

        {/* SVG Routing Lines (Downward Convergence + Upward Reverse Pulse) */}
        <svg
          width={1080}
          height={1920}
          style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
        >
          <defs>
            <linearGradient id="beamGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#5fd4bd" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#0f7a69" stopOpacity="0.5" />
            </linearGradient>
          </defs>

          {nodeXs.map((nx, idx) => {
            const pathTop = `M ${nx} ${nodeY + 86} C ${nx} 740, 540 720, 540 ${hubY - 76}`;
            const len = 620;
            const dashOff = len * (1 - convergeProg);

            // Reverse pulse dot moving UP from hub to each node
            const upT = Math.max(0, Math.min(1, (reversePulse - 0.35) / 0.65));
            const px = interpolate(upT, [0, 1], [540, nx]);
            const py = interpolate(upT, [0, 1], [hubY - 70, nodeY + 86]);

            return (
              <g key={idx}>
                <path
                  d={pathTop}
                  fill="none"
                  stroke={allIgnited ? "#5fd4bd" : "url(#beamGrad)"}
                  strokeWidth={allIgnited ? 5 : 3.5}
                  strokeDasharray={len}
                  strokeDashoffset={dashOff}
                  strokeLinecap="round"
                  opacity={allIgnited ? 0.95 : 0.72}
                />
                {reversePulse > 0.35 && reversePulse < 1 && (
                  <circle
                    cx={px}
                    cy={py}
                    r={12}
                    fill="#ffffff"
                    stroke="#5fd4bd"
                    strokeWidth={5}
                  />
                )}
              </g>
            );
          })}

          {/* Hub -> Phone trunk line */}
          <line
            x1={540}
            y1={hubY + 76}
            x2={540}
            y2={phoneY - 170}
            stroke="#5fd4bd"
            strokeWidth={allIgnited ? 6 : 4}
            strokeDasharray={320}
            strokeDashoffset={320 * (1 - Math.max(0, (convergeProg - 0.35) / 0.65))}
            strokeLinecap="round"
          />

          {/* Reverse pulse dot moving UP from Phone to Hub */}
          {reversePulse > 0 && reversePulse <= 0.42 && (
            <circle
              cx={540}
              cy={interpolate(reversePulse / 0.42, [0, 1], [phoneY - 170, hubY + 76])}
              r={14}
              fill="#ffffff"
              stroke="#5fd4bd"
              strokeWidth={5}
            />
          )}
        </svg>

        {/* Top 4 AI Desktop Nodes */}
        {TOOL_ORDER.map((tool, i) => {
          const enter = spring({
            frame: Math.max(0, frame - i * 8),
            fps,
            config: { damping: 16, stiffness: 160 },
          });
          const idleFloat = Math.sin(frame * 0.09 + i * 1.4) * 8;
          const ignitedScale = allIgnited
            ? 1.08 + 0.03 * Math.sin(frame * 0.25 + i)
            : 1;

          return (
            <div
              key={tool}
              style={{
                position: "absolute",
                left: nodeXs[i] - 78,
                top: nodeY - 78 + idleFloat,
                width: 156,
                height: 156,
                borderRadius: 38,
                background: allIgnited ? "#102825" : "#11161f",
                border: `2.5px solid ${allIgnited ? c.signal : "rgba(255,255,255,0.16)"}`,
                boxShadow: allIgnited
                  ? `0 0 54px rgba(95,212,189,0.55)`
                  : "0 18px 40px rgba(0,0,0,0.6)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
                transform: `scale(${enter * ignitedScale})`,
                opacity: enter,
              }}
            >
              <AiBrandIcon
                tool={tool}
                size={54}
                color={allIgnited ? "#5fd4bd" : AI_TOOLS[tool].brandColor}
              />
              <span
                style={{
                  color: allIgnited ? "#ffffff" : c.muted,
                  fontSize: 21,
                  fontWeight: 800,
                }}
              >
                {AI_TOOLS[tool].shortName}
              </span>
              {allIgnited && (
                <div
                  style={{
                    position: "absolute",
                    top: -16,
                    padding: "4px 12px",
                    borderRadius: 99,
                    background: c.signal,
                    color: "#04211c",
                    fontSize: 15,
                    fontWeight: 900,
                  }}
                >
                  ACTIVE
                </div>
              )}
            </div>
          );
        })}

        {/* Center MirrorMixCloud Routing Core */}
        {frame >= 98 && (
          <div
            style={{
              position: "absolute",
              left: 540 - 76,
              top: hubY - 76,
              width: 152,
              height: 152,
              borderRadius: 38,
              background: "#091b1a",
              border: `2.5px solid ${c.signal}`,
              boxShadow: `0 0 ${allIgnited ? 90 : 48}px rgba(95,212,189,0.48)`,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              transform: `scale(${hubScale})`,
            }}
          >
            <MirrorMixLogo
              size={104}
              drawProgress={interpolate(frame, [104, 150], [0, 1], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
              })}
            />
          </div>
        )}

        {/* Bottom Minimalist Glowing Smartphone Silhouette */}
        {frame >= 136 && (
          <div
            style={{
              position: "absolute",
              left: 540 - 210,
              top: phoneY - 170,
              width: 420,
              height: 360,
              borderRadius: 48,
              background: "linear-gradient(180deg, #131a24 0%, #0b0f15 100%)",
              border: `3px solid ${allIgnited ? c.signal : "rgba(95,212,189,0.45)"}`,
              boxShadow: `0 30px 90px rgba(0,0,0,0.8), 0 0 60px rgba(95,212,189,0.22)`,
              transform: `scale(${phoneScale})`,
              padding: "32px 30px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span style={{ color: "#ffffff", fontSize: 26, fontWeight: 900 }}>
                MirrorMix Mobile
              </span>
              <span
                style={{
                  padding: "6px 14px",
                  borderRadius: 99,
                  background: c.signalSoft,
                  color: c.signal,
                  fontSize: 18,
                  fontWeight: 800,
                }}
              >
                {allIgnited ? "4/4 SYNCED" : "CONNECTED"}
              </span>
            </div>

            {/* 4 mini icons inside mobile dock */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                padding: "18px 20px",
                borderRadius: 24,
                background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.08)",
              }}
            >
              {TOOL_ORDER.map((tool) => (
                <div
                  key={tool}
                  style={{
                    width: 66,
                    height: 66,
                    borderRadius: 18,
                    background: allIgnited ? c.signalSoft : "#161c26",
                    border: `1.5px solid ${allIgnited ? c.signal : c.line}`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <AiBrandIcon
                    tool={tool}
                    size={32}
                    color={AI_TOOLS[tool].brandColor}
                  />
                </div>
              ))}
            </div>

            {/* Trigger bar with tap ripple */}
            <div
              style={{
                position: "relative",
                padding: "18px 22px",
                borderRadius: 20,
                background: allIgnited ? c.signal : "#1a222d",
                color: allIgnited ? "#05201c" : "#ffffff",
                fontSize: 24,
                fontWeight: 900,
                textAlign: "center",
              }}
            >
              {allIgnited ? "⚡ ALL DESKTOPS ACTIVE" : "TAP TO CONTROL DESKTOPS ↑"}

              {tapRing > 0 && tapRing < 1 && (
                <div
                  style={{
                    position: "absolute",
                    left: "50%",
                    top: "50%",
                    width: 90 + tapRing * 220,
                    height: 90 + tapRing * 220,
                    borderRadius: "50%",
                    border: "4px solid #5fd4bd",
                    transform: "translate(-50%, -50%)",
                    opacity: 1 - tapRing,
                  }}
                />
              )}
            </div>
          </div>
        )}
      </AbsoluteFill>

      {/* Phase 4: Iconic Minimal Brand Lockup */}
      {frame >= 342 && (
        <AbsoluteFill
          style={{
            justifyContent: "center",
            alignItems: "center",
            textAlign: "center",
            padding: "0 72px",
            opacity: outroIn,
            transform: `scale(${interpolate(outroIn, [0, 1], [0.9, 1])})`,
          }}
        >
          <div
            style={{
              marginBottom: 46,
              borderRadius: 46,
              boxShadow: "0 0 110px rgba(95,212,189,0.42)",
            }}
          >
            <MirrorMixLogo
              size={186}
              drawProgress={interpolate(frame, [348, 386], [0, 1], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
              })}
            />
          </div>
          <div
            style={{
              fontSize: 88,
              fontWeight: 900,
              color: "#ffffff",
              letterSpacing: "-0.02em",
              marginBottom: 22,
            }}
          >
            MirrorMixCloud
          </div>
          <div
            style={{
              fontSize: 40,
              fontWeight: 800,
              color: c.signal,
              marginBottom: 18,
            }}
          >
            手机直控多 AI 桌面端
          </div>
          <div
            style={{
              fontSize: 24,
              fontWeight: 600,
              color: c.muted,
              letterSpacing: "0.14em",
            }}
          >
            MOBILE REMOTE FOR YOUR LOCAL AI DESKTOPS
          </div>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};

export const Scheme4VisualConcept: React.FC = () => {
  return (
    <AbsoluteFill style={{ background: "#05070b" }}>
      {/* Front-and-center cinematic electronic score */}
      <Audio src={staticFile("audio/bgm-concept.mp3")} volume={0.65} />

      {/* Precision-synced SFX choreography */}
      <Sequence from={0}>
        <Audio src={staticFile("audio/sfx-pulse.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={60}>
        <Audio src={staticFile("audio/sfx-riser.wav")} volume={0.68} />
      </Sequence>
      <Sequence from={98}>
        <Audio src={staticFile("audio/sfx-impact.wav")} volume={0.85} />
      </Sequence>
      <Sequence from={138}>
        <Audio src={staticFile("audio/sfx-whoosh.wav")} volume={0.62} />
      </Sequence>
      <Sequence from={224}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.85} />
      </Sequence>
      <Sequence from={232}>
        <Audio src={staticFile("audio/sfx-pulse.wav")} volume={0.78} />
      </Sequence>
      <Sequence from={276}>
        <Audio src={staticFile("audio/sfx-done.wav")} volume={0.82} />
      </Sequence>
      <Sequence from={346}>
        <Audio src={staticFile("audio/sfx-impact.wav")} volume={0.85} />
      </Sequence>

      <VisualConceptFlow />
    </AbsoluteFill>
  );
};
