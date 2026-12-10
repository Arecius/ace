// The pause between two looks at a run's containers.
export const pause = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
