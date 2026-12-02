# @crewhaus/docker-images

Dockerfiles for each harness shape (`docker/<shape>/Dockerfile`) and the registry digests
`crewhaus build-image --push` records (`docker/digests.json`).

## Running continuously

Containers aren't a supported way to run a harness continuously yet. Use a Linux or Mac
machine with the service installed (`crewhaus hangar install`): it restarts the daemons a
person started after a reboot, keeps each harness's records on disk, and says in
`crewhaus daemon status` what can stop them.

Why not yet: a daemon image's default command does not start its own shape, so an image run
as it is does nothing a harness asked for, and an image keeps no `.crewhaus` directory of its
own across a restart unless you mount one. `crewhaus build-image` says this once each time it
runs.
