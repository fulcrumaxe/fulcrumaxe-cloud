import { readFileSync } from "node:fs";

/**
 * A cgroup file's text, or undefined when the cgroup is gone. A transient scope disappears the moment its last process exits, so the directory can vanish between a check
 * that it exists and the read. ENOENT and ENODEV there mean "no processes left"; any other failure is a real one and is rethrown.
 */
export function readCgroupFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENODEV") return undefined;
    throw error;
  }
}

export const pidsIn = (text: string | undefined): number[] => (text ?? "").split("\n").filter((l) => /^\d+$/.test(l)).map(Number);
