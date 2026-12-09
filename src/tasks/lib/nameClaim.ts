// Holding a step's container name with a container of Ace's own, to prove that no create
// request for that name is still on its way to Docker.

// Docker can finish creating a step's container after the Compose client that asked for it was
// ended: on a real engine, Ctrl-C or SIGTERM ends `docker compose run` within a tenth of a second,
// and the container appears later, in state Created, or stays running. So every step's container
// has a name of its own and a create-event watch started before Compose. A name holder alone
// cannot prove that an earlier create request will not reach Docker after its release.
export const claimDeadlineMs = 20000;

export const claimPauseMs = 100;

// Observe the holder after queued Docker work has had a turn, before releasing its name.
export const claimObservationMs = 250;
