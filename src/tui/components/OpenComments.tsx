import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { OpenComment } from "../../core/github/reviewThreads.ts";
import { openUrl } from "../../platform/opener.ts";
import { Button, MouseBox, useBindings, useMouseNavigation } from "../mouse.tsx";
import { useListWindow } from "../useListWindow.ts";
import { useTheme } from "../useTheme.tsx";
import { wrapSegments } from "../editor.ts";

export function OpenComments({comments, unavailable, loading, error, prStatus, active, width, height, setHints}: {
  comments: OpenComment[]; unavailable: number; loading: boolean; error: string; prStatus: string;
  active: boolean; width: number; height: number; setHints: (h: string) => void;
}) {
  const c = useTheme();
  const [selected, setSelected] = useState("");
  const [detailId, setDetailId] = useState("");
  const [offset, setOffset] = useState(0);
  const index = Math.max(0, comments.findIndex(row => row.id === selected));
  const current = comments[index];
  const detail = comments.find(row => row.id === detailId);
  const message = error === "not-authed" ? "Sign in with gh auth login to load review comments." :
    error === "gh-missing" ? "Install the GitHub CLI to load review comments." :
    error ? "Could not refresh review comments · press r to retry." :
    loading ? "Loading review comments…" : unavailable ? `Comments unavailable on ${unavailable} PR${unavailable === 1 ? "" : "s"} · press r to retry.` : "";
  const room = Math.max(1, height - 7 - (message ? 1 : 0));
  const {start, scroll} = useListWindow(comments.length, index, room);
  const lines = detail ? [`${detail.pr} · ${detail.title}`, [detail.author, detail.location,
    detail.replies ? `${detail.replies} ${detail.replies === 1 ? "reply" : "replies"} on GitHub` : ""].filter(Boolean).join(" · "),
    "", ...(detail.body || "(empty comment)").split("\n")] : [];
  const wrapped = wrapSegments(lines, Math.max(1, width - 5));
  const top = Math.min(offset, Math.max(0, wrapped.length - room));
  const move = (n: number) => {
    if (detail) setOffset(Math.max(0, Math.min(top + n, wrapped.length - room)));
    else if (comments.length) setSelected(comments[Math.min(comments.length - 1, Math.max(0, index + n))].id);
  };
  const read = (comment: OpenComment) => { setSelected(comment.id); setDetailId(comment.id); setOffset(0); };
  const back = () => setDetailId("");
  const hints = detail ? "commentThread" : "openComments";
  useEffect(() => { if (active) setHints(hints); }, [active, hints, setHints]);
  useMouseNavigation({back}, 4, active && !!detail);
  useBindings((input, key) => {
    if (key.upArrow || input === "k") move(-1);
    else if (key.downArrow || input === "j") move(1);
    else if (key.escape && detail) back();
    else if (key.return && current && !detail) read(current);
    else if (input === "o" && (detail || current)) openUrl((detail ?? current).url);
  }, {isActive: active});

  return <MouseBox borderStyle="round" borderColor={c.border} paddingX={1} flexGrow={1} flexDirection="column"
    onScroll={n => { if (!detail) scroll(n); move(n); }}>
    {message && <Text color={c.warn} wrap="truncate">{message}</Text>}
    {detail ? <>
      <Box><Button color={c.accentHi} onClick={back}> Back </Button>
        <Button color={c.accentHi} onClick={() => openUrl(detail.url)}> Open thread on GitHub </Button></Box>
      {wrapped.slice(top, top + room).map((part,i) =>
        <Text key={i} wrap="truncate">{lines[part.row].slice(part.start, part.end) || " "}</Text>)}
    </> : <>
      {comments.slice(start, start + room).map(row =>
        <Button key={row.id} backgroundColor={current?.id === row.id ? c.bg3 : undefined}
          onClick={() => read(row)} wrap="truncate">
          {current?.id === row.id ? "› " : "  "}<Text color={c.accentHi}>{row.pr}</Text>
          {" · "}{row.author}{" · "}{row.body.replace(/\s+/g, " ") || "(empty comment)"}
        </Button>)}
      {!comments.length && !message && <Text color={c.muted}>{prStatus || "No unresolved review comments."}</Text>}
    </>}
  </MouseBox>;
}
