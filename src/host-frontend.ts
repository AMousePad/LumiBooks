import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { setup as mount } from "./ui/app";
import { checkHost } from "./ui/host-update/check";

export function setup(ctx: SpindleFrontendContext) {
  return checkHost(ctx, mount);
}
