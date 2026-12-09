// What the removals of a run's containers share: Docker's answer for a container it is already
// removing, and the pause between two looks.

// What `docker rm` answers for a container Docker is already removing, as it does for a `--rm`
// container whose task was ended: it is going, and its name is free once it has gone.
export const removing = /removal of container .+ is already in progress/i;

export const pause = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
