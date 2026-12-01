type Target = {
  readonly id: string;
  readonly os: NodeJS.Platform;
  readonly cpu: NodeJS.Architecture;
  readonly bunTarget: string;
  readonly binary: string;
};

declare const targets: readonly Target[];
export = targets;
