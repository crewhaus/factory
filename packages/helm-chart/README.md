# @crewhaus/helm-chart

A Helm chart (`helm/crewhaus`) that deploys a harness image with a service, an optional
ingress and an OpenTelemetry collector.

## Running continuously

Containers aren't a supported way to run a harness continuously yet. Use a Linux or Mac
machine with the service installed (`crewhaus hangar install`): it restarts the daemons a
person started after a reboot, keeps each harness's records on disk, and says in
`crewhaus daemon status` what can stop them.

Why not yet: the chart keeps no persistent `.crewhaus` directory, so a pod that restarts
starts without the run ledger, the approvals and the dedupe records a harness keeps there,
and the image it runs does not start its own shape by default. `crewhaus cloud deploy` says
this once each time it deploys.
