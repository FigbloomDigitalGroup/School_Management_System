import type { Ctx } from "../lib";

/** One slice of the demo. `run` reads what it needs from ctx, creates what is missing (never edits or removes), and reports through ctx.step. */
export interface DemoModule {
  name: string;
  /** One line for the README / --list. */
  about: string;
  run(ctx: Ctx): Promise<void>;
}
