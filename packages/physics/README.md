# @irtio/physics

[Rapier](https://rapier.rs) physics as an [IRT](https://irt.io) stepper, shared by the room and
the client's prediction, in 2D and 3D.

The full guide is at [irt.io/docs/room/guides/physics](https://irt.io/docs/room/guides/physics).

## Install

```sh
npm install @irtio/physics @dimforge/rapier2d-compat@0.21.0   # or @dimforge/rapier3d-compat@0.21.0
```

Rapier is a peer dependency at exactly the version above: another version fails to install, or
leaves the package running on a Rapier it wasn't built for.

## License

MIT
