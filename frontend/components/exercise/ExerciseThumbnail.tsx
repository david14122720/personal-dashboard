"use client";

import { useState } from "react";
import { DumbbellIcon } from "./ExerciseIcons";

/**
 * Optional remote catalog image (free-exercise-db URLs come from the API;
 * never copied into the repo). When `images[0]` is absent or fails to load,
 * an inert placeholder keeps the layout stable — the UI works without images.
 */
export default function ExerciseThumbnail({
  src,
  alt,
  className,
}: {
  src?: string | null;
  alt: string;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const usable = typeof src === "string" && src.trim() !== "" && failedSrc !== src;
  const classes =
    className ??
    "flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-hair bg-card";
  if (!usable) {
    return (
      <span aria-hidden="true" className={`${classes} text-muted`}>
        <DumbbellIcon className="h-7 w-7" />
      </span>
    );
  }
  return (
    <span className={`${classes} overflow-hidden bg-deck`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailedSrc(src)}
        className="h-full w-full object-cover"
      />
    </span>
  );
}
