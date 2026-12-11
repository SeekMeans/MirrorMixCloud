import React from "react";
import { AiToolId, BRAND_PATHS } from "./brand";

export const AiBrandIcon: React.FC<{
  tool: AiToolId;
  size?: number;
  color?: string;
}> = ({ tool, size = 32, color = "currentColor" }) => {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={color}
      fillRule="evenodd"
    >
      <path d={BRAND_PATHS[tool]} />
    </svg>
  );
};

export const MirrorMixLogo: React.FC<{
  size?: number;
  drawProgress?: number;
  bg?: string;
}> = ({ size = 84, drawProgress = 1, bg = "#0b6e6a" }) => {
  const dash = 40;
  const offset = dash * (1 - Math.max(0, Math.min(1, drawProgress)));
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      style={{ display: "block" }}
    >
      <rect width="32" height="32" rx="7.5" fill={bg} />
      <g
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        transform="translate(4 4)"
      >
        <path
          d="M3 6h5.5c3 0 4 2 5 6s2 6 5 6H21"
          stroke="#f4fbfa"
          strokeWidth="2.4"
          strokeDasharray={dash}
          strokeDashoffset={offset}
        />
        <path
          d="M3 18h5.5c1.6 0 2.6-.6 3.4-1.8"
          stroke="#b7e4df"
          strokeWidth="2.4"
          strokeDasharray={dash}
          strokeDashoffset={offset}
        />
        <path
          d="M15.1 7.8C15.9 6.6 16.9 6 18.5 6H21"
          stroke="#b7e4df"
          strokeWidth="2.4"
          strokeDasharray={dash}
          strokeDashoffset={offset}
        />
      </g>
    </svg>
  );
};
