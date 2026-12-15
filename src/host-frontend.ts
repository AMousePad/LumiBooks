import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { setup as mount } from "./frontend";
import { checkHost } from "./host-update";

export function setup(ctx: SpindleFrontendContext) {
  return checkHost(ctx, mount);
}
