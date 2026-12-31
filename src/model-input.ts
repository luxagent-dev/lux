import * as z from "zod";
import { MODEL_IDS, currentModel } from "./models.ts";

export const modelInput = z.preprocess(currentModel, z.enum(MODEL_IDS));
