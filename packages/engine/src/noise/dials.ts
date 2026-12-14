/** Global humanness dial plus one dial per noise layer (all 0..1). */
export interface NoiseDials {
  humanness: number;
  trait: number;
  daily: number;
  situation: number;
  biases: number;
  slips: number;
  social: number;
  life: number;
  off_script: number;
}

export const DEFAULT_DIALS: NoiseDials = {
  humanness: 0.6,
  trait: 1,
  daily: 1,
  situation: 1,
  biases: 1,
  slips: 1,
  social: 1,
  life: 1,
  off_script: 1,
};

/** Effective strength of one layer = global dial x layer dial. */
export const layer = (d: NoiseDials, name: Exclude<keyof NoiseDials, "humanness">): number => d.humanness * d[name];
