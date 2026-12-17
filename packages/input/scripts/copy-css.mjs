// tsc doesn't copy the stylesheet, and cp isn't there in every shell this repository builds in.
import { copyFileSync, mkdirSync } from "node:fs";

const pkg = new URL("..", import.meta.url);
mkdirSync(new URL("dist", pkg), { recursive: true });
copyFileSync(new URL("src/ui/ui.css", pkg), new URL("dist/ui.css", pkg));
