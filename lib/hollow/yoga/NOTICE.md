# Layout engine provenance

`lib/hollow/yoga/index.ts` is an original TypeScript implementation
written for hollow. It implements the CSS flexbox sizing model for
the API surface hollow uses, with semantics matched against the
previous engine by differential testing before that engine was
removed.

The previous engine was Yoga (facebook/yoga), distributed to hollow
as the `yoga-layout-prebuilt` npm package (version 1.10.0):

- `yoga-layout-prebuilt` is MIT licensed, copyright Vadim Demedes.
  It contained a precompiled asm.js build (588,097 bytes, no WASM)
  of Yoga's JavaScript bindings.
- Yoga itself is distributed under a BSD-style license with a
  patent grant, copyright Facebook, Inc. and its affiliates.

No code from Yoga or from `yoga-layout-prebuilt` is copied in this
directory. The constant values in `index.ts` match the previous
engine's enum values so the adapter in `lib/hollow/yoga-layout.ts`
needed no changes beyond the import. This notice preserves the
attribution record for the replaced dependency.
