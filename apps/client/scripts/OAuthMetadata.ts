import { CreatePostScope } from "@repo/domain/Post";
import { Config, Effect, Option, Schema } from "effect";

await Effect.runPromise(
  Effect.gen(function* () {
    const configured = yield* Config.option(
      Config.NonEmptyString("VITE_OAUTH_ORIGIN"),
    );

    if (Option.isNone(configured)) return;

    const origin = configured.value;

    const metadata = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )({
      client_id: `${origin}/oauth-client-metadata.json`,
      client_name: "Effect × AT Protocol",
      application_type: "web",
      redirect_uris: [`${origin}/`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      dpop_bound_access_tokens: true,
      scope: `atproto ${CreatePostScope}`,
    });

    yield* Effect.promise(() =>
      Bun.write("dist/oauth-client-metadata.json", metadata),
    );
  }),
);
