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
import { AI_TOOLS, AiToolId, COLORS, FONTS } from "../shared/brand";
import { AiBrandIcon, MirrorMixLogo } from "../shared/Icons";
import { DesktopWindowCard, PhoneMockup, SubtitleBar } from "../shared/Mockups";

const c = COLORS.dark;

export const getScheme3Timing = () => {
  const s1 = secToFrames(VO_DURATIONS.s3_01) + 22;
  const s2 = secToFrames(VO_DURATIONS.s3_02) + 24;
  const s3 = secToFrames(VO_DURATIONS.s3_03) + 24;
  const s4 = secToFrames(VO_DURATIONS.s3_04) + 38;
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

// Beat 1: Relatable pain point — all desktop AIs stuck on "Waiting for confirmation"
const Scene1PainHook: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const headlineIn = spring({ frame, fps, config: { damping: 14, stiffness: 200 } });
  const shake = frame > 34 && frame < 56 ? Math.sin(frame * 2.6) * 7 : 0;

  const stuckTools: AiToolId[] = ["claude", "codex", "cursor"];

  return (
    <AbsoluteFill
      style={{
        background: "linear-gradient(180deg, #111620 0%, #090c11 100%)",
        fontFamily: FONTS.sans,
      }}
    >
      {/* Subtle amber warning glow */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "48%",
          width: 820,
          height: 820,
          borderRadius: "50%",
          transform: "translate(-50%, -50%)",
          background:
            "radial-gradient(circle, rgba(226,166,90,0.22) 0%, transparent 70%)",
        }}
      />

      {/* Big punchy hook title */}
      <div
        style={{
          position: "absolute",
          top: 145,
          left: 64,
          right: 64,
          textAlign: "center",
          transform: `scale(${interpolate(headlineIn, [0, 1], [1.18, 1])})`,
          opacity: headlineIn,
        }}
      >
        <div
          style={{
            display: "inline-block",
            padding: "10px 24px",
            borderRadius: 14,
            background: c.amber,
            color: "#111",
            fontSize: 30,
            fontWeight: 900,
            marginBottom: 24,
          }}
        >
          ⚠ AI 玩家真实痛点
        </div>
        <div
          style={{
            fontSize: 72,
            fontWeight: 900,
            color: "#ffffff",
            lineHeight: 1.2,
          }}
        >
          装了一堆顶级 AI
          <br />
          <span style={{ color: c.amber }}>一离开电脑全卡住？</span>
        </div>
      </div>

      {/* 3 Desktop Windows stuck in amber waiting state */}
      <div
        style={{
          position: "absolute",
          top: 520,
          left: 90,
          right: 90,
          display: "flex",
          flexDirection: "column",
          gap: 30,
          transform: `translateX(${shake}px)`,
        }}
      >
        {stuckTools.map((tool, i) => {
          const p = spring({
            frame: Math.max(0, frame - 16 - i * 12),
            fps,
            config: { damping: 14, stiffness: 210 },
          });
          return (
            <div
              key={tool}
              style={{
                transform: `translateY(${interpolate(p, [0, 1], [60, 0])}px) scale(${0.92 + 0.08 * p})`,
                opacity: p,
              }}
            >
              <DesktopWindowCard
                tool={tool}
                theme="dark"
                waiting
                width={900}
                progress={0.45 + i * 0.1}
                statusNote="⚠ 卡在「等你确认」"
              />
            </div>
          );
        })}
      </div>

      <SubtitleBar
        theme="dark"
        accent={c.amber}
        text="一离开电脑，全卡在「等你确认」干瞪眼？"
      />
    </AbsoluteFill>
  );
};

// Beat 2: Notification pops -> Mobile takeover flips amber to mint
const Scene2Takeover: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const notifDrop = spring({ frame, fps, config: { damping: 15, stiffness: 190 } });
  const resolved = frame >= 48;
  const tap = interpolate(frame, [38, 56], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const phoneIn = spring({
    frame: Math.max(0, frame - 10),
    fps,
    config: { damping: 16, stiffness: 160 },
  });

  return (
    <AbsoluteFill
      style={{
        background: "linear-gradient(180deg, #0d141b 0%, #090c11 100%)",
        fontFamily: FONTS.sans,
      }}
    >
      {/* Top lock-screen style push notification */}
      <div
        style={{
          position: "absolute",
          top: 105,
          left: 72,
          right: 72,
          transform: `translateY(${interpolate(notifDrop, [0, 1], [-140, 0])}px)`,
          padding: "22px 26px",
          borderRadius: 28,
          background: resolved
            ? "rgba(23, 58, 52, 0.96)"
            : "rgba(58, 44, 21, 0.96)",
          border: `2px solid ${resolved ? c.signal : c.amber}`,
          boxShadow: "0 20px 50px rgba(0,0,0,0.55)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <MirrorMixLogo size={54} />
          <div>
            <div
              style={{
                color: "#ffffff",
                fontSize: 28,
                fontWeight: 900,
              }}
            >
              {resolved ? "已远程放行 · Claude 继续运行" : "本机 Claude 等待确认"}
            </div>
            <div
              style={{
                color: resolved ? c.signal : c.amber,
                fontSize: 22,
                fontWeight: 700,
                marginTop: 4,
              }}
            >
              {resolved
                ? "家里电脑桌面端已同步恢复执行 ✓"
                : "点开手机，直接接管桌面端会话"}
            </div>
          </div>
        </div>
        <div style={{ fontSize: 38 }}>{resolved ? "✅" : "🔔"}</div>
      </div>

      {/* Phone Mockup taking over */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: 300,
          transform: `translate(-50%, ${interpolate(phoneIn, [0, 1], [140, 0])}px)`,
          opacity: phoneIn,
        }}
      >
        <PhoneMockup
          theme="dark"
          activeTool="claude"
          width={600}
          height={1080}
          alertBanner={resolved ? undefined : "本机 Claude 请求执行单测"}
          tapProgress={tap}
          customPrompt={resolved ? "允许继续，跑完测试发我结果" : "重构登录鉴权中间件"}
          customReply={
            resolved
              ? "已接管本机 Claude Desktop，14/14 单测全部通过 ✓"
              : "等待你在电脑上点击确认..."
          }
          showTyping={resolved}
        />
      </div>

      <SubtitleBar
        theme="dark"
        text="手机弹个提醒，点开直接接管电脑会话！"
      />
    </AbsoluteFill>
  );
};

// Beat 3: 3 Rapid-Fire Life Scenarios (Subway, Coffee, Bed)
const Scene3ThreeLifeScenes: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const scenes: Array<{
    emoji: string;
    place: string;
    tool: AiToolId;
    action: string;
    result: string;
    delay: number;
  }> = [
    {
      emoji: "🚇",
      place: "通勤地铁上",
      tool: "cursor",
      action: "点一下 Cursor 继续写代码",
      result: "本机 Cursor 已恢复 · 60fps 适配完成 ✓",
      delay: 4,
    },
    {
      emoji: "☕",
      place: "买咖啡排队",
      tool: "claude",
      action: "顺手切 Claude 看重构进度",
      result: "本机 Claude 已同步 · 单测全绿 ✓",
      delay: 54,
    },
    {
      emoji: "🛏️",
      place: "躺床上准备睡",
      tool: "codex",
      action: "再给 Codex 派下一个优化任务",
      result: "本机 Codex 已接单 · 后台连夜跑 ✓",
      delay: 108,
    },
  ];

  return (
    <AbsoluteFill
      style={{
        background: "linear-gradient(180deg, #0b1118 0%, #090c11 100%)",
        fontFamily: FONTS.sans,
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 135,
          left: 64,
          right: 64,
          textAlign: "center",
        }}
      >
        <div
          style={{
            color: c.signal,
            fontSize: 28,
            fontWeight: 900,
            letterSpacing: "0.1em",
            marginBottom: 12,
          }}
        >
          ANYWHERE · 随时随地调度
        </div>
        <div style={{ color: "#ffffff", fontSize: 66, fontWeight: 900 }}>
          人在外面，活照样跑
        </div>
      </div>

      <div
        style={{
          position: "absolute",
          top: 365,
          left: 64,
          right: 64,
          display: "flex",
          flexDirection: "column",
          gap: 34,
        }}
      >
        {scenes.map((item, idx) => {
          const p = spring({
            frame: Math.max(0, frame - item.delay),
            fps,
            config: { damping: 14, stiffness: 185 },
          });
          const doneGlow = frame > item.delay + 20;
          return (
            <div
              key={item.place}
              style={{
                opacity: p,
                transform: `translateX(${interpolate(p, [0, 1], [idx % 2 === 0 ? -90 : 90, 0])}px)`,
                padding: "36px 36px",
                borderRadius: 32,
                background: c.surface,
                border: `2.5px solid ${doneGlow ? c.signal : c.line}`,
                boxShadow: doneGlow
                  ? `0 22px 54px rgba(0,0,0,0.48), 0 0 34px ${c.signalGlow}`
                  : "0 16px 40px rgba(0,0,0,0.35)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 18,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                  <span style={{ fontSize: 48 }}>{item.emoji}</span>
                  <span
                    style={{
                      padding: "8px 20px",
                      borderRadius: 99,
                      background: c.signalSoft,
                      color: c.signal,
                      fontSize: 26,
                      fontWeight: 900,
                    }}
                  >
                    {item.place}
                  </span>
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "10px 18px",
                    borderRadius: 14,
                    background: c.bar,
                    border: `1px solid ${c.line}`,
                  }}
                >
                  <AiBrandIcon
                    tool={item.tool}
                    size={26}
                    color={AI_TOOLS[item.tool].brandColor}
                  />
                  <span style={{ color: c.ink, fontSize: 22, fontWeight: 800 }}>
                    {AI_TOOLS[item.tool].shortName}
                  </span>
                </div>
              </div>

              <div
                style={{
                  color: "#ffffff",
                  fontSize: 42,
                  fontWeight: 900,
                  marginBottom: 14,
                }}
              >
                {item.action}
              </div>

              <div
                style={{
                  padding: "14px 20px",
                  borderRadius: 16,
                  background: doneGlow ? c.signalSoft : c.rail,
                  color: doneGlow ? c.signal : c.muted,
                  fontSize: 24,
                  fontWeight: 700,
                }}
              >
                {item.result}
              </div>
            </div>
          );
        })}
      </div>

      <SubtitleBar
        theme="dark"
        text="地铁切 Cursor · 买咖啡看 Claude · 躺床上派 Codex"
      />
    </AbsoluteFill>
  );
};

// Beat 4: Viral Punchline Outro
const Scene4Punchline: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const p1 = spring({ frame, fps, config: { damping: 14, stiffness: 190 } });
  const p2 = spring({
    frame: Math.max(0, frame - 14),
    fps,
    config: { damping: 14, stiffness: 190 },
  });
  const brandIn = spring({
    frame: Math.max(0, frame - 26),
    fps,
    config: { damping: 16, stiffness: 150 },
  });

  return (
    <AbsoluteFill
      style={{
        background: "radial-gradient(circle at 50% 45%, #122624 0%, #090c11 65%)",
        fontFamily: FONTS.sans,
        justifyContent: "center",
        alignItems: "center",
        padding: "0 68px",
        textAlign: "center",
      }}
    >
      <div
        style={{
          fontSize: 88,
          fontWeight: 900,
          color: "#ffffff",
          lineHeight: 1.18,
          transform: `scale(${interpolate(p1, [0, 1], [1.25, 1])})`,
          opacity: p1,
        }}
      >
        电脑替你加班
      </div>
      <div
        style={{
          fontSize: 96,
          fontWeight: 900,
          color: c.signal,
          lineHeight: 1.2,
          marginTop: 12,
          marginBottom: 68,
          textShadow: `0 0 50px ${c.signalGlow}`,
          transform: `scale(${interpolate(p2, [0, 1], [1.25, 1])})`,
          opacity: p2,
        }}
      >
        手机当遥控器！
      </div>

      <div
        style={{
          opacity: brandIn,
          transform: `translateY(${interpolate(brandIn, [0, 1], [40, 0])}px)`,
          padding: "36px 46px",
          borderRadius: 36,
          background: c.surface,
          border: `2px solid ${c.signal}`,
          boxShadow: `0 24px 70px rgba(0,0,0,0.6), 0 0 40px ${c.signalGlow}`,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 18,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <MirrorMixLogo size={76} />
          <div style={{ textAlign: "left" }}>
            <div style={{ color: "#ffffff", fontSize: 48, fontWeight: 900 }}>
              MirrorMixCloud
            </div>
            <div style={{ color: c.muted, fontSize: 24, fontWeight: 600 }}>
              多 AI 桌面端 · 手机直连会话台
            </div>
          </div>
        </div>
        <div
          style={{
            marginTop: 8,
            padding: "10px 24px",
            borderRadius: 999,
            background: c.signalSoft,
            color: c.signal,
            fontSize: 24,
            fontWeight: 800,
          }}
        >
          开源免费 · 不调 API · 评论区扣「AI」看部署
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const Scheme3PainPointHook: React.FC = () => {
  const t = getScheme3Timing();

  return (
    <AbsoluteFill style={{ background: c.bg }}>
      <Audio src={staticFile("audio/bgm-upbeat.mp3")} volume={0.2} />

      <Sequence from={t.s1Start + 5}>
        <Audio src={staticFile("audio/vo-s3_01.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s2Start + 6}>
        <Audio src={staticFile("audio/vo-s3_02.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s3Start + 6}>
        <Audio src={staticFile("audio/vo-s3_03.mp3")} volume={1.0} />
      </Sequence>
      <Sequence from={t.s4Start + 6}>
        <Audio src={staticFile("audio/vo-s3_04.mp3")} volume={1.0} />
      </Sequence>

      {/* Snappy SFX */}
      <Sequence from={16}>
        <Audio src={staticFile("audio/sfx-alert.wav")} volume={0.65} />
      </Sequence>
      <Sequence from={32}>
        <Audio src={staticFile("audio/sfx-alert.wav")} volume={0.55} />
      </Sequence>
      <Sequence from={t.s2Start}>
        <Audio src={staticFile("audio/sfx-alert.wav")} volume={0.7} />
      </Sequence>
      <Sequence from={t.s2Start + 42}>
        <Audio src={staticFile("audio/sfx-tap.wav")} volume={0.75} />
      </Sequence>
      <Sequence from={t.s2Start + 48}>
        <Audio src={staticFile("audio/sfx-done.wav")} volume={0.65} />
      </Sequence>
      <Sequence from={t.s3Start + 4}>
        <Audio src={staticFile("audio/sfx-pop.wav")} volume={0.6} />
      </Sequence>
      <Sequence from={t.s3Start + 54}>
        <Audio src={staticFile("audio/sfx-pop.wav")} volume={0.6} />
      </Sequence>
      <Sequence from={t.s3Start + 108}>
        <Audio src={staticFile("audio/sfx-pop.wav")} volume={0.6} />
      </Sequence>
      <Sequence from={t.s3Start + 128}>
        <Audio src={staticFile("audio/sfx-done.wav")} volume={0.6} />
      </Sequence>
      <Sequence from={t.s4Start}>
        <Audio src={staticFile("audio/sfx-impact.wav")} volume={0.72} />
      </Sequence>

      <Sequence from={t.s1Start} durationInFrames={t.s1Dur}>
        <Scene1PainHook />
      </Sequence>
      <Sequence from={t.s2Start} durationInFrames={t.s2Dur}>
        <Scene2Takeover />
      </Sequence>
      <Sequence from={t.s3Start} durationInFrames={t.s3Dur}>
        <Scene3ThreeLifeScenes />
      </Sequence>
      <Sequence from={t.s4Start} durationInFrames={t.s4Dur}>
        <Scene4Punchline />
      </Sequence>
    </AbsoluteFill>
  );
};
