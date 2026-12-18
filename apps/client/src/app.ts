import { Schema } from "effect";
import { Component, Route, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Composer } from "./Composer";
import { Timeline } from "./Timeline";
import { BrowserLogin } from "./BrowserLogin";

export const Routes = Route.union(
  { Home: Route.make("/") },
  Route.redirect("/index.html", () => ({
    _tag: "Home",
    params: {},
    search: {},
  })),
);

const Message = UiSchema.TaggedEnum({
  ChangedAccount: { did: Schema.NullOr(Schema.String) },
});

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: Routes }),
  model: Schema.Struct({ accountDid: Schema.NullOr(Schema.String) }),
  message: Message,
})
  .make({
    init: () => ({ accountDid: null }),
    update: { ChangedAccount: ($, { did }) => $.evolve({ accountDid: did }) },
    view: (h, model) =>
      h.main.class("workspace").children(
        h.header
          .class("page-header")
          .children(
            h.h1("AT Protocol stack"),
            h.p(
              "Publish from either test account and follow both PDSes in one timeline.",
            ),
          ),
        h.div.class("columns").children(
          h.section
            .class("surface")
            .attr("aria-labelledby", "composer-title")
            .children(
              h.h2.attr("id", "composer-title").children("Write a post"),
              Composer(h, {
                onEmit: {
                  ChangedAccount: ({ did }) => Message.ChangedAccount({ did }),
                },
              }),
            ),
          h.section
            .class("surface")
            .attr("aria-labelledby", "timeline-title")
            .children(
              h.h2.attr("id", "timeline-title").children("AppView timeline"),
              h.p
                .class("section-description")
                .children(
                  "Posts from both PDSes appear here as the AppView indexes them.",
                ),
              Timeline(h, { props: { accountDid: model.accountDid } }),
            ),
        ),
      ),
  })
  .pipe(Component.provide(BrowserLogin.layer, { server: false }));
