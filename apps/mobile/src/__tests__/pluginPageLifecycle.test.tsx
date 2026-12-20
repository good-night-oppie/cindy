// @vitest-environment jsdom
import { act, useImperativeHandle, type ComponentProps, type ReactNode, type Ref } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import legacyDocument from "./fixtures/plugin-page-v0.1.97.json";
import { PluginPage } from "../plugins/PluginPage";

const native = vi.hoisted(() => ({
  appState: "active",
  status: "online",
  listeners: new Set<(value: string) => void>(),
  invoke: vi.fn(),
  postMessage: vi.fn<(value: string) => void>(),
  onMessage: undefined as ((event: { nativeEvent: { data: string } }) => void) | undefined,
  onError: undefined as (() => void) | undefined,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Modal: ({ children, visible }: { children: ReactNode; visible: boolean }) => visible ? <div>{children}</div> : null,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress(): void }) =>
    <button onClick={onPress}>{children}</button>,
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
  StyleSheet: { create: (value: unknown) => value },
  AppState: {
    get currentState() { return native.appState; },
    addEventListener: (_event: string, listener: (value: string) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-webview", () => ({
  default: ({ ref, onMessage, onError }: {
    ref: Ref<{ postMessage(value: string): void }>;
    onMessage: typeof native.onMessage;
    onError: () => void;
  }) => {
    native.onMessage = onMessage;
    native.onError = onError;
    useImperativeHandle(ref, () => ({ postMessage: native.postMessage }), []);
    return <div data-testid="legacy-webview" />;
  },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/AppText", () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ status: native.status, invoke: native.invoke }),
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ mode: "light", colors: {} }),
  useThemedStyles: () => ({}),
  fontWeight: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
}));
vi.mock("../plugins/PluginNativeIntent", () => ({ PluginNativeIntent: () => null }));
vi.mock("../../modules/cindy-html-preview/src/CindyHtmlPreviewModule", () => ({ default: null }));
vi.mock("../plugins/PluginDirectoryPicker", () => ({ PluginDirectoryPicker: () => null }));
vi.mock("../plugins/PluginModelPicker", () => ({ PluginModelPicker: () => null }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("suspends the released page flow and resumes a failed poll after reconnect without resending channel posts", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>";
  const mime = "text/html";
  const page = { ...legacyDocument, files: [{ path: legacyDocument.entry, size: Buffer.byteLength(html), mime }] };
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    switch (request.actionId) {
      case "open:panel": return { result: page };
      case "asset": return { result: { mime, base64: Buffer.from(html).toString("base64") } };
      case "poll":
        if (native.status === "offline") throw new Error("Disconnected");
        return { result: { events: [], confirms: [] } };
      default: return { result: {} };
    }
  });
  const props: ComponentProps<typeof PluginPage> = {
    deviceId: "device", pluginId: page.pluginId, surface: "panel", onTask: vi.fn(),
  };
  const view = render(<PluginPage {...props} />);
  const actions = () => native.invoke.mock.calls.map(([, , [request]]) => [request.actionId, request.input]);
  const appState = (value: string) => act(async () => {
    native.appState = value;
    native.listeners.forEach(listener => listener(value));
  });
  const message = (data: object) => act(async () => {
    native.onMessage?.({ nativeEvent: { data: JSON.stringify({ pageId: page.pageId, ...data }) } });
  });
  await act(async () => {});
  const webview = view.getByTestId("legacy-webview");
  await message({ type: "ready" });
  await message({ type: "post", channel: "practice-ui", data: { submit: 1 } });
  await message({ type: "events-ack", sequence: 12 });
  await appState("background");
  await message({ type: "post", channel: "practice-ui", data: { submit: 2 } });
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(actions().map(([action]) => action)).toEqual(["open:panel", "asset", "poll", "post", "suspend"]);

  native.status = "offline";
  await appState("active");
  expect(view.getByText("plugins.pageUnconfirmed")).toBeTruthy();
  native.status = "online";
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  expect(view.getByTestId("legacy-webview")).toBe(webview);
  expect(actions().filter(([action]) => action === "poll")).toEqual([
    ["poll", { pageId: page.pageId, after: 0 }],
    ["poll", { pageId: page.pageId, after: 12 }],
    ["poll", { pageId: page.pageId, after: 12 }],
  ]);
  expect(actions().filter(([action]) => action === "post")).toEqual([
    ["post", { pageId: page.pageId, channel: "practice-ui", data: { submit: 1 } }],
  ]);
  expect(native.postMessage.mock.calls.map(([value]) => JSON.parse(value))
    .filter(value => value.type === "lifecycle").map(value => value.active)).toEqual([true, false, true]);
  view.unmount();
  expect(actions().at(-1)).toEqual(["close", { pageId: page.pageId }]);
});

it.each([
  ["open:panel", "deadline"], ["asset", "deadline"], ["ready", "deadline"],
  ["open:panel", "manual"], ["asset", "manual"], ["ready", "manual"],
])("recovers a pending %s via %s without replaying the old page", async (stage, recovery) => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.invoke.mockReset();
  native.appState = "active";
  native.status = "online";
  const blocked = Promise.withResolvers<void>();
  const closed: string[] = [];
  let opened = 0;
  let signal: AbortSignal | undefined;
  const file = { path: legacyDocument.entry, size: 2, mime: "text/html" };
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    const action = request.actionId;
    const pageId = action === "open:panel" ? String(++opened) : request.input.pageId;
    if (pageId === "1" && action === stage) {
      signal = options.cancelWhileQueued;
      await blocked.promise;
    }
    if (action === "open:panel") return { result: { ...legacyDocument, pageId, files: [file] } };
    if (action === "asset") return { result: { mime: file.mime, base64: btoa("ok") } };
    if (action === "close") closed.push(pageId);
    return { result: { events: [], confirms: [] } };
  });
  const props: ComponentProps<typeof PluginPage> = {
    deviceId: "device", pluginId: legacyDocument.pluginId, surface: "panel", onTask: vi.fn(),
  };
  const view = render(<PluginPage {...props} />);
  await act(async () => {});
  const oldError = stage === "ready" ? native.onError : undefined;
  for (let i = 0; i < 5; i++) {
    native.status = "offline";
    view.rerender(<PluginPage {...props} />);
    native.status = "online";
    view.rerender(<PluginPage {...props} />);
  }
  expect(opened).toBe(1);
  expect(view.getByText("plugins.reopen")).toBeTruthy();
  if (recovery === "deadline") {
    await act(() => vi.advanceTimersByTimeAsync(45_001));
    expect(view.getByText("plugins.pageUnconfirmed")).toBeTruthy();
    expect(view.queryByTestId("legacy-webview")).toBeNull();
  }
  await act(async () => { view.getByText("plugins.reopen").click(); });
  expect(opened).toBe(2);
  if (stage !== "ready") expect(signal?.aborted).toBe(true);
  const current = view.getByTestId("legacy-webview");
  await act(async () => {
    native.onMessage?.({ nativeEvent: { data: JSON.stringify({ type: "ready", pageId: "2" }) } });
    oldError?.();
    blocked.resolve();
  });
  expect(closed).toEqual(["1"]);
  await act(() => vi.advanceTimersByTimeAsync(46_000));
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  expect(view.queryByText("plugins.reopen")).toBeNull();
  expect(view.getByTestId("legacy-webview")).toBe(current);
  view.unmount();
  expect(closed).toEqual(["1", "2"]);
});
