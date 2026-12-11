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
import { FPS, VO_DURATIONS, secToFrames } from "../audioTiming";
import { AI_TOOLS, AiToolId, COLORS, FONTS, TOOL_ORDER } from "../shared/brand";
import { AiBrandIcon, MirrorMixLogo } from "../shared/Icons";
import { DesktopWindowCard, PhoneMockup, SubtitleBar } from "../shared/Mockups";

const c = COLORS.dark;

export const getScheme1Timing = () => {
  const s1 = secToFrames(VO_DURATIONS.s1_01) + 22;
  const s2 = secToFrames(VO_DURATIONS.s1_02) + 22;
  const s3 = secToFrames(VO_DURATIONS.s1_03) + 26;
  const s4 = secToFrames(VO_DURATIONS.s1_04) + 20;
  const s5 = secToFrames(VO_DURATIONS.s1_05) + 40;
  return {
    s1Start: 0,
    s1Dur: s1,
    s2Start: s1,
    s2Dur: s2,
    s3Start: s1 + s2,
    s3Dur: s3,
    s4Start: s1 + s2 + s3,
    s4Dur: s4,
    s5Start: s1 + s2 + s3 + s4,
    s5Dur: s5,
    total: s1 + s2 + s3 + s4 + s5,
  };
};

const CyberGridBg: React.FC<{ glowY?: number }> = ({ glowY = 48 }) => {
  const frame = useCurrentFrame();
  const shift = (frame * 1.2) % 80;
  return (
    <AbsoluteFill style={{ background: c.bg, overflow: "hidden" }}>
      <div
        style={{
          position: "absolute",
          inset: -80,
          backgroundImage: `linear-gradient(rgba(95,212,189,0.06) 1px, transparent 1px), linear-gradient(90deg, rgba(95,212,189,0.06) 1px, transparent 1px)`,
          backgroundSize: "80px 80px",
          transform: `translateY(${shift}px)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: `${glowY}%`,
          width: 900,
          height: 900,
          borderRadius: "50%",
          transform: "translate(-50%, -50%)",
          background:
            "radial-gradient(circle, rgba(95,212,189,0.22) 0%, rgba(15,122,105,0.08) 40%, transparent 72%)",
        }}
      />
    </AbsoluteFill>
  );
};

// Beat 1: Desktop chaos -> Hook
const Scene1Hook: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const flash = interpolate(frame, [26, 30, 38], [0, 0.85, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const chaosOpacity = interpolate(frame, [22, 30], [1, 0.16], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const titleIn = spring({
    frame: Math.max(0, frame - 24),
    fps,
    config: { damping: 14, stiffness: 200 },
  });
  const shakeX = frame < 24 ? Math.sin(frame * 1.9) * 6 : 0;

  return (
    <AbsoluteFill>
      <CyberGridBg glowY={40} />
      {/* Chaotic overlapping desktop windows */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          opacity: chaosOpacity,
          transform: `translateX(${shakeX}px)`,
        }}
      >
        {TOOL_ORDER.map((tool, i) => {
          const positions = [
            { x: 90, y: 310, r: -8 },
            { x: 460, y: 420, r: 7 },
            { x: 140, y: 690, r: 5 },
            { x: 440, y: 860, r: -6 },
          ][i];
          const s = spring({
            frame: Math.max(0, frame - i * 3),
            fps,
            config: { damping: 15, stiffness: 220 },
          });
          return (
            <div
              key={tool}
              style={{
                position: "absolute",
                left: positions.x,
                top: positions.y,
                transform: `scale(${0.8 + 0.25 * s}) rotate(${positions.r}deg)`,
              }}
            >
              <DesktopWindowCard
                tool={tool}
                theme="dark"
                waiting
                width={500}
                progress={0.35 + i * 0.12}
                statusNote="已锁屏 / 暂停"
              />
            </div>
          );
        })}
      </div>

      {/* Impact dark veil + Bold kinetic headline */}
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: "0 80px",
        }}
      >
        <div
          style={{
            transform: `scale(${interpolate(titleIn, [0, 1], [1.28, 1])})`,
            opacity: titleIn,
            textAlign: "center",
            fontFamily: FONTS.sans,
          }}
        >
          <div
            style={{
              display: "inline-block",
              padding: "10px 22px",
              borderRadius: 999,
              background: c.amberSoft,
              border: `1.5px solid ${c.amber}`,
              color: c.amber,
              fontSize: 28,
              fontWeight: 800,
              marginBottom: 30,
              letterSpacing: "0.08em",
            }}
          >
            DESKTOP AI · 痛点直击
          </div>
          <div
            style={{
              fontSize: 96,
              fontWeight: 900,
              color: "#ffffff",
              lineHeight: 1.15,
              textShadow: "0 18px 50px rgba(0,0,0,0.8)",
            }}
          >
            离开电脑
            <br />
            <span style={{ color: c.signal }}>你的 AI 就停工了？</span>
          </div>
        </div>
      </AbsoluteFill>

      {/* Flash overlay */}
      <AbsoluteFill
        style={{
          background: c.signal,
          opacity: flash * 0.22,
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};

// Beat 2: 4 AI tools pulled into 1 mobile phone
const Scene2Aggregate: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const phoneRise = spring({
    frame,
    fps,
    config: { damping: 16, stiffness: 150 },
  });
  const phoneY = interpolate(phoneRise, [0, 1], [320, 0]);

  const absorbProgress = interpolate(frame, [16, 56], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const activeIdx = Math.min(3, Math.floor(frame / 28) % 4);

  return (
    <AbsoluteFill>
      <CyberGridBg glowY={52} />

      {/* Top headline */}
      <div
        style={{
          position: "absolute",
          top: 130,
          left: 64,
          right: 64,
          textAlign: "center",
          fontFamily: FONTS.sans,
        }}
      >
        <div
          style={{
            color: c.signal,
            fontSize: 28,
            fontWeight: 800,
            letterSpacing: "0.14em",
            marginBottom: 14,
          }}
        >
          MULTI-AI HUB · 一站聚合
        </div>
        <div
          style={{
            color: "#ffffff",
            fontSize: 66,
            fontWeight: 900,
            lineHeight: 1.2,
          }}
        >
          多个 AI 桌面端
          <br />
          <span style={{ color: c.signal }}>收进一部手机</span>
        </div>
      </div>

      {/* Curved SVG energy beams pulling 4 icons into the phone */}
      <svg
        width={1080}
        height={1920}
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        {[
          { sx: 140, sy: 480, ex: 340, ey: 820 },
          { sx: 940, sy: 480, ex: 340, ey: 900 },
          { sx: 120, sy: 1220, ex: 340, ey: 980 },
          { sx: 950, sy: 1220, ex: 340, ey: 1060 },
        ].map((p, idx) => {
          const d = `M ${p.sx} ${p.sy} Q 540 ${(p.sy + p.ey) / 2 - 40} ${p.ex} ${p.ey}`;
          return (
            <path
              key={idx}
              d={d}
              fill="none"
              stroke={c.signal}
              strokeWidth={4}
              strokeOpacity={0.55 * (1 - absorbProgress * 0.45)}
              strokeDasharray="14 10"
              strokeDashoffset={-frame * 5}
            />
          );
        })}
      </svg>

      {/* Flying AI Badges converging into phone */}
      {TOOL_ORDER.map((tool, i) => {
        const starts = [
          { x: 110, y: 450 },
          { x: 870, y: 450 },
          { x: 90, y: 1180 },
          { x: 880, y: 1180 },
        ][i];
        const target = { x: 300, y: 780 + i * 74 };
        const p = spring({
          frame: Math.max(0, frame - 14 - i * 5),
          fps,
          config: { damping: 18, stiffness: 120 },
        });
        const x = interpolate(p, [0, 1], [starts.x, target.x]);
        const y = interpolate(p, [0, 1], [starts.y, target.y]);
        const scale = interpolate(p, [0, 0.8, 1], [1.2, 0.9, 0.0]);
        const opacity = interpolate(p, [0, 0.78, 1], [1, 1, 0]);

        return (
          <div
            key={tool}
            style={{
              position: "absolute",
              left: x,
              top: y,
              transform: `scale(${scale})`,
              opacity,
              width: 110,
              height: 110,
              borderRadius: 28,
              background: c.surface,
              border: `2px solid ${c.signal}`,
              boxShadow: `0 0 36px ${c.signalGlow}`,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
            }}
          >
            <AiBrandIcon tool={tool} size={46} color={AI_TOOLS[tool].brandColor} />
            <span
              style={{
                color: c.ink,
                fontSize: 16,
                fontWeight: 800,
                fontFamily: FONTS.sans,
              }}
            >
              {AI_TOOLS[tool].shortName}
            </span>
          </div>
        );
      })}

      {/* Center Phone */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: 470,
          transform: `translate(-50%, ${phoneY}px)`,
        }}
      >
        <PhoneMockup
          theme="dark"
          activeTool={TOOL_ORDER[activeIdx]}
          width={560}
          height={980}
          showTyping
        />
      </div>

      <SubtitleBar
        theme="dark"
        text="Claude · Codex · Cursor，全收进一部手机"
      />
    </AbsoluteFill>
  );
};

// Beat 3: Live 3D Desktop AI fleet controlled from mobile
const Scene3LiveControl: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const cycle = Math.floor(frame / 48) % 3;
  const activeTool: AiToolId = (["claude", "codex", "cursor"] as AiToolId[])[cycle];
  const localCycleFrame = frame % 48;
  const tapProgress = interpolate(localCycleFrame, [4, 24], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const pulseTravel = interpolate(localCycleFrame, [10, 32], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const desktopTools: AiToolId[] = ["claude", "codex", "cursor"];
  const desktopXs = [48, 385, 722];

  const enter = spring({ frame, fps, config: { damping: 16, stiffness: 160 } });

  return (
    <AbsoluteFill>
      <CyberGridBg glowY={30} />

      {/* Header label */}
      <div
        style={{
          position: "absolute",
          top: 105,
          width: "100%",
          textAlign: "center",
          fontFamily: FONTS.sans,
        }}
      >
        <span
          style={{
            padding: "10px 24px",
            borderRadius: 999,
            background: c.signalSoft,
            border: `1.5px solid ${c.signal}`,
            color: c.signal,
            fontSize: 26,
            fontWeight: 800,
          }}
        >
          ⚡ 手机实时遥控 · 多台本机 AI 桌面端
        </span>
      </div>

      {/* Upper 3 Desktop AI Windows in 3D perspective */}
      <div
        style={{
          position: "absolute",
          top: 205,
          left: 0,
          right: 0,
          height: 360,
          opacity: enter,
        }}
      >
        {desktopTools.map((tool, i) => {
          const isAct = tool === activeTool;
          const lift = isAct ? -18 : 0;
          const prog = isAct
            ? interpolate(localCycleFrame, [12, 46], [0.32, 0.98], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
              })
            : 0.72;
          return (
            <div
              key={tool}
              style={{
                position: "absolute",
                left: desktopXs[i],
                top: i === 1 ? 10 : 48,
                transform: `translateY(${lift}px) scale(${isAct ? 1.05 : 0.96})`,
              }}
            >
              <DesktopWindowCard
                tool={tool}
                theme="dark"
                active={isAct}
                width={310}
                progress={prog}
                statusNote={isAct ? "手机指令执行中" : "后台待命"}
              />
            </div>
          );
        })}
      </div>

      {/* Signal lines from Phone UP to the 3 Desktop Windows */}
      <svg
        width={1080}
        height={1920}
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        {desktopTools.map((tool, i) => {
          const tx = desktopXs[i] + 155;
          const ty = i === 1 ? 390 : 428;
          const isAct = tool === activeTool;
          const d = `M 540 690 C 540 540, ${tx} 560, ${tx} ${ty}`;
          const dotX = interpolate(pulseTravel, [0, 1], [540, tx]);
          const dotY = interpolate(pulseTravel, [0, 1], [690, ty]);
          return (
            <g key={tool}>
              <path
                d={d}
                fill="none"
                stroke={isAct ? c.signal : "rgba(155,163,178,0.28)"}
                strokeWidth={isAct ? 5 : 2.5}
                strokeDasharray={isAct ? "none" : "10 10"}
              />
              {isAct && pulseTravel > 0 && pulseTravel < 1 && (
                <circle
                  cx={dotX}
                  cy={dotY}
                  r={13}
                  fill="#ffffff"
                  stroke={c.signal}
                  strokeWidth={5}
                />
              )}
            </g>
          );
        })}
      </svg>

      {/* Lower Phone Controller */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: 670,
          transform: `translateX(-50%) scale(${interpolate(enter, [0, 1], [0.92, 1])})`,
        }}
      >
        <PhoneMockup
          theme="dark"
          activeTool={activeTool}
          width={560}
          height={910}
          tapProgress={tapProgress}
          showTyping
        />
      </div>

      <SubtitleBar
        theme="dark"
        text="手机轻点一下，电脑上的 AI 桌面端同步干活"
      />
    </AbsoluteFill>
  );
};

// Beat 4: No API / Local Native Proof Cards
const Scene4Proof: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const cards = [
    {
      tag: "ZERO API COST",
      title: "不调 API，不重复花钱",
      desc: "直接复用你已登录的本机桌面端额度",
      icon: "💸",
    },
    {
      tag: "LOCAL NATIVE",
      title: "直连桌面窗口与本地会话",
      desc: "电脑上聊到一半，手机无缝接着写",
      icon: "⚡",
    },
    {
      tag: "PRIVATE FIRST",
      title: "仅监听本机 · 安全可控",
      desc: "配合 Tailscale / 隧道，随时随地远程接管",
      icon: "🔒",
    },
  ];

  return (
    <AbsoluteFill>
      <CyberGridBg glowY={50} />
      <div
        style={{
          position: "absolute",
          top: 170,
          left: 72,
          right: 72,
          fontFamily: FONTS.sans,
        }}
      >
        <div
          style={{
            color: c.signal,
            fontSize: 28,
            fontWeight: 800,
            letterSpacing: "0.14em",
            marginBottom: 16,
          }}
        >
          WHY MIRRORMIXCLOUD
        </div>
        <div
          style={{
            color: "#ffffff",
            fontSize: 70,
            fontWeight: 900,
            lineHeight: 1.18,
            marginBottom: 56,
          }}
        >
          不是套壳网页
          <br />
          <span style={{ color: c.signal }}>是你的本机 AI 控制台</span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 30 }}>
          {cards.map((card, i) => {
            const p = spring({
              frame: Math.max(0, frame - i * 11),
              fps,
              config: { damping: 16, stiffness: 180 },
            });
            return (
              <div
                key={card.tag}
                style={{
                  transform: `translateY(${interpolate(p, [0, 1], [50, 0])}px)`,
                  opacity: p,
                  padding: "36px 38px",
                  borderRadius: 28,
                  background: c.surface,
                  border: `2px solid ${i === 0 ? c.signal : c.line}`,
                  boxShadow:
                    i === 0
                      ? `0 20px 60px rgba(0,0,0,0.5), 0 0 36px ${c.signalGlow}`
                      : "0 16px 40px rgba(0,0,0,0.35)",
                  display: "flex",
                  alignItems: "center",
                  gap: 28,
                }}
              >
                <div
                  style={{
                    width: 86,
                    height: 86,
                    borderRadius: 24,
                    background: c.signalSoft,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 44,
                    flexShrink: 0,
                  }}
                >
                  {card.icon}
                </div>
                <div>
                  <div
                    style={{
                      color: c.signal,
                      fontSize: 18,
                      fontWeight: 800,
                      letterSpacing: "0.12em",
                      marginBottom: 8,
                    }}
                  >
                    {card.tag}
                  </div>
                  <div
                    style={{
                      color: "#ffffff",
                      fontSize: 38,
                      fontWeight: 900,
                      marginBottom: 8,
                    }}
                  >
                    {card.title}
                  </div>
                  <div style={{ color: c.muted, fontSize: 25, fontWeight: 500 }}>
                    {card.desc}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <SubtitleBar theme="dark" text="不调 API，不重复花钱，直连本机原有会话" />
    </AbsoluteFill>
  );
};

// Beat 5: Brand Outro
const Scene5Outro: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const logoIn = spring({ frame, fps, config: { damping: 14, stiffness: 150 } });
  const drawProg = interpolate(frame, [4, 34], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const textIn = spring({
    frame: Math.max(0, frame - 14),
    fps,
    config: { damping: 16, stiffness: 160 },
  });

  return (
    <AbsoluteFill>
      <CyberGridBg glowY={46} />
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: "0 72px",
          fontFamily: FONTS.sans,
          textAlign: "center",
        }}
      >
        <div
          style={{
            transform: `scale(${interpolate(logoIn, [0, 1], [0.6, 1])})`,
            opacity: logoIn,
            marginBottom: 42,
            boxShadow: `0 0 80px ${c.signalGlow}`,
            borderRadius: 42,
          }}
        >
          <MirrorMixLogo size={172} drawProgress={drawProg} />
        </div>

        <div
          style={{
            opacity: textIn,
            transform: `translateY(${interpolate(textIn, [0, 1], [28, 0])}px)`,
          }}
        >
          <div
            style={{
              fontSize: 82,
              fontWeight: 900,
              color: "#ffffff",
              letterSpacing: "-0.02em",
              marginBottom: 20,
            }}
          >
            MirrorMixCloud
          </div>
          <div
            style={{
              fontSize: 46,
              fontWeight: 800,
              color: c.signal,
              marginBottom: 46,
            }}
          >
            一台手机，遥控全套桌面 AI
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "center",
              gap: 18,
              flexWrap: "wrap",
            }}
          >
            {TOOL_ORDER.map((id) => (
              <div
                key={id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "14px 22px",
                  borderRadius: 16,
                  background: c.surface,
                  border: `1.5px solid ${c.line}`,
                  color: c.ink,
                  fontSize: 24,
                  fontWeight: 700,
                }}
              >
                <AiBrandIcon tool={id} size={26} color={AI_TOOLS[id].brandColor} />
                {AI_TOOLS[id].shortName}
              </div>
            ))}
          </div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

export const Scheme1CyberDeck: React.FC = () => {
  const t = getScheme1Timing();

  return (
    <AbsoluteFill style={{ background: c.bg }}>
      {/* Ambient Cyber BGM */}
      <Audio src={staticFile("audio/bgm-cyber.mp3")} volume={0.22} />

      {/* Voiceover tracks */}
      <Sequence from={t.s1Start + 6}>
        <Audio src={staticFile("audio/vo-s1_01.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s2Start + 8}>
        <Audio src={staticFile("audio/vo-s1_02.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s3Start + 6}>
        <Audio src={staticFile("audio/vo-s1_03.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s4Start + 6}>
        <Audio src={staticFile("audio/vo-s1_04.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s5Start + 6}>
        <Audio src={staticFile("audio/vo-s1_05.mp3")} volume={1.0} />
      </Sequence>

      {/* Precision SFX */}
      <Sequence from={24}>
        <Audio src={staticFile("audio/sfx-impact.wav")} volume={0.7} />
      </Sequence>
      <Sequence from={t.s2Start}>
        <Audio src={staticFile("audio/sfx-whoosh.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={t.s2Start + 22}>
        <Audio src={staticFile("audio/sfx-pulse.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={t.s3Start + 6}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.65} />
      </Sequence>
      <Sequence from={t.s3Start + 18}>
        <Audio src={staticFile("audio/sfx-pulse.wav")} volume={0.5} />
      </Sequence>
      <Sequence from={t.s3Start + 54}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.65} />
      </Sequence>
      <Sequence from={t.s3Start + 66}>
        <Audio src={staticFile("audio/sfx-pulse.wav")} volume={0.5} />
      </Sequence>
      <Sequence from={t.s3Start + 102}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.65} />
      </Sequence>
      <Sequence from={t.s3Start + 114}>
        <Audio src={staticFile("audio/sfx-done.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={t.s4Start}>
        <Audio src={staticFile("audio/sfx-whoosh.wav")} volume={0.5} />
      </Sequence>
      <Sequence from={t.s5Start}>
        <Audio src={staticFile("audio/sfx-impact.wav")} volume={0.65} />
      </Sequence>

      {/* Visual Scenes */}
      <Sequence from={t.s1Start} durationInFrames={t.s1Dur}>
        <Scene1Hook />
      </Sequence>
      <Sequence from={t.s2Start} durationInFrames={t.s2Dur}>
        <Scene2Aggregate />
      </Sequence>
      <Sequence from={t.s3Start} durationInFrames={t.s3Dur}>
        <Scene3LiveControl />
      </Sequence>
      <Sequence from={t.s4Start} durationInFrames={t.s4Dur}>
        <Scene4Proof />
      </Sequence>
      <Sequence from={t.s5Start} durationInFrames={t.s5Dur}>
        <Scene5Outro />
      </Sequence>
    </AbsoluteFill>
  );
};
