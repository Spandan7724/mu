// Loads @mu-agent/core next to an extension that brings its own, different copy.
import { ExtensionHost } from "@mu-agent/core";
import { ExtensionHost as OtherHost } from "mismatch-ext";

if (ExtensionHost === OtherHost) throw new Error("the install was not mismatched");
console.log("loaded two copies of @mu-agent/core");
