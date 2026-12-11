import React from "react";
import { Composition } from "remotion";
import { FPS } from "./audioTiming";
import {
  Scheme1CyberDeck,
  getScheme1Timing,
} from "./compositions/Scheme1CyberDeck";
import {
  Scheme2MinimalEditorial,
  getScheme2Timing,
} from "./compositions/Scheme2MinimalEditorial";
import {
  Scheme3PainPointHook,
  getScheme3Timing,
} from "./compositions/Scheme3PainPointHook";
import {
  SCHEME4_DURATION,
  Scheme4VisualConcept,
} from "./compositions/Scheme4VisualConcept";

export const RemotionRoot: React.FC = () => {
  const s1 = getScheme1Timing();
  const s2 = getScheme2Timing();
  const s3 = getScheme3Timing();

  return (
    <>
      <Composition
        id="Scheme1CyberDeck"
        component={Scheme1CyberDeck}
        durationInFrames={s1.total}
        fps={FPS}
        width={1080}
        height={1920}
      />
      <Composition
        id="Scheme2MinimalEditorial"
        component={Scheme2MinimalEditorial}
        durationInFrames={s2.total}
        fps={FPS}
        width={1080}
        height={1920}
      />
      <Composition
        id="Scheme3PainPointHook"
        component={Scheme3PainPointHook}
        durationInFrames={s3.total}
        fps={FPS}
        width={1080}
        height={1920}
      />
      <Composition
        id="Scheme4VisualConcept"
        component={Scheme4VisualConcept}
        durationInFrames={SCHEME4_DURATION}
        fps={FPS}
        width={1080}
        height={1920}
      />
    </>
  );
};
