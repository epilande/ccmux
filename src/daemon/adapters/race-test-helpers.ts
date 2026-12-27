import { spyOn } from "bun:test";
import { appendFileSync } from "fs";

/**
 * Stand in for an agent writing to its log while ccmux reads it: `appended`
 * lands on disk right after the first whole-file read of `path` returns its
 * bytes, and before the reader does anything else with the file.
 *
 * Wraps `Bun.file` rather than a reader function, so it holds for any reader
 * that goes through it. Only test files import this. Returns a restore
 * function, and `fired()` so a test can prove the append really happened.
 */
export function appendAfterFirstRead(
  path: string,
  appended: string,
): { fired: () => boolean; restore: () => void } {
  const realFile = Bun.file.bind(Bun);
  let fired = false;
  const afterRead = <T>(result: T): T => {
    if (!fired) {
      fired = true;
      appendFileSync(path, appended);
    }
    return result;
  };
  const spy = spyOn(Bun, "file").mockImplementation(((target: string) => {
    const file = realFile(target);
    if (target !== path) return file;
    const { text, arrayBuffer } = file;
    file.text = () => text.call(file).then(afterRead);
    file.arrayBuffer = () => arrayBuffer.call(file).then(afterRead);
    return file;
  }) as typeof Bun.file);
  return { fired: () => fired, restore: () => spy.mockRestore() };
}
