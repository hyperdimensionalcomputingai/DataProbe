import type { Provider } from "../../packages/app/types";
import { rpcError } from "../../packages/app/ErrorText";
/** Same-origin requests use a per-process credential that never enters persisted UI state. */
export function browserProvider(): Provider {
  let credential: Promise<string> | undefined;
  const session = () =>
    (credential ??= fetch("/api/session")
      .then(async (r) => {
        if (!r.ok)
          throw new Error(
            "The local graph service is unavailable. Run just start web.",
          );
        const session = (await r.json()) as {
          token: string;
          outdated?: boolean;
        };
        if (session.outdated)
          throw new Error(
            "DataProbe's local service is older than this window: it was rebuilt after it started. Run just start web to restart it.",
          );
        return session.token;
      })
      .catch((error) => {
        credential = undefined;
        throw error;
      }));
  return {
    mode: "Chrome",
    async rpc<T>(request: Record<string, unknown>): Promise<T> {
      const token = await session();
      const response = await fetch("/api/rpc", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Probe-Token": token,
        },
        body: JSON.stringify(request),
      });
      const text = await response.text();
      let value: unknown = null;
      if (text) {
        try {
          value = JSON.parse(text);
        } catch {
          if (response.status === 403) credential = undefined;
          const detail = text.trim().slice(0, 200);
          throw new Error(
            detail
              ? `Request failed (${response.status}): ${detail}`
              : `Request failed (${response.status})`,
          );
        }
      }
      if (response.status === 403) credential = undefined;
      if (!response.ok) throw rpcError(value);
      return value as T;
    },
    async readMapRange(offset, length, revision) {
      // The server reads only the bundled or chosen map file; the page never names a path.
      const response = await fetch("/api/map-file", {
        headers: {
          Range: `bytes=${offset}-${offset + length - 1}`,
          "If-Match": `"${revision}"`,
          "X-Probe-Token": await session(),
        },
      });
      if (response.status === 403) credential = undefined;
      if (response.status !== 206)
        throw new Error(
          (await response.json().catch(() => null))?.error ??
            `Map file read failed (${response.status})`,
        );
      return response.arrayBuffer();
    },
    readJsonFile: () =>
      new Promise<string | null>((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.onchange = async () => {
          try {
            const file = input.files?.[0];
            if (!file) return resolve(null);
            if (file.size > 1_048_576)
              throw new Error("Project JSON exceeds 1 MiB");
            resolve(await file.text());
          } catch (error) {
            reject(error);
          }
        };
        input.oncancel = () => resolve(null);
        input.click();
      }),
    saveJsonFile: async (name, contents) => {
      const url = URL.createObjectURL(
        new Blob([contents], { type: "application/json" }),
      );
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = `${name.replace(/[^a-zA-Z0-9._-]+/g, "-") || "project"}.json`;
        link.click();
        return true;
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    },
  };
}
