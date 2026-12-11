import { spawn } from "node:child_process";

export async function copyText(text: string): Promise<void> {
  const choices = process.platform === "darwin" ? [["pbcopy"]] :
    [...(process.env.WAYLAND_DISPLAY ? [["wl-copy"]] : []), ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]];
  for (const [name, ...args] of choices) {
    const bin = Bun.which(name);
    if (!bin) continue;
    const ok = await new Promise<boolean>(resolve => {
      const child = spawn(bin, args, {stdio: ["pipe", "ignore", "ignore"]});
      child.once("error", () => resolve(false));
      child.stdin.on("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
      child.stdin.end(text);
    });
    if (ok) return;
  }
  throw new Error("Clipboard unavailable");
}
