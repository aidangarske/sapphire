import { expect, it } from "bun:test";
import { Box, Text } from "ink";
import { render } from "ink-testing-library";
import { MouseBox, MouseProvider, Button, useBindings, useMouseNavigation } from "./mouse.tsx";
import { Prompt } from "./components/Prompt.tsx";

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

it("routes presses, releases, scroll and side buttons to the visible control", async () => {
  const events: string[] = [];
  function Panel() {
    useMouseNavigation({back: () => events.push("back"), forward: () => events.push("forward")}, 1);
    useBindings(input => events.push("key " + input));
    return <Box paddingLeft={2} flexDirection="column">
      <Button shortcut="r">Refresh</Button>
      <MouseBox onClick={() => events.push("parent")} onScroll={n => events.push("scroll " + n)}>
        <MouseBox onClick={at => events.push(at.double ? "double" : "child")}><Text>job</Text></MouseBox>
      </MouseBox>
    </Box>;
  }
  const ui = render(<MouseProvider><Panel /></MouseProvider>);
  try {
    await settle();
    const send = async (sequence: string) => { ui.stdin.write(sequence); await settle(); };
    await send("\x1b[<0;3;1M\x1b[<0;3;1m");
    await send("\x1b[<0;4;2M\x1b[<0;4;2m");
    await send("\x1b[<0;4;2M");
    await send("\x1b[<65;4;2M");
    await send("\x1b[<128;1;1M\x1b[<129;1;1M");
    await send("\x1b[<0;1;9M");
    await send("x");
    expect(events).toEqual(["key r", "child", "double", "scroll 3", "back", "forward", "key x"]);
  } finally { ui.unmount(); }
});

it("keeps terminal reports out of a prompt and accepts pasted mouse-like text", async () => {
  let value = "";
  const ui = render(<MouseProvider><Prompt label="Name" onCancel={() => {}} onSubmit={v => {value = v;}} /></MouseProvider>);
  try {
    await settle();
    ui.stdin.write("\x1b[<0;1;");
    ui.stdin.write("1M\x1b[<0;1;1m");
    ui.stdin.write("\x1b[200~[<0;1;1M\x1b[201~");
    await settle();
    ui.stdin.write("\r");
    await settle();
    expect(value).toBe("[<0;1;1M");
  } finally { ui.unmount(); }
});
