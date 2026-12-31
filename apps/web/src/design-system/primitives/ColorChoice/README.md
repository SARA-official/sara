# ColorChoice

Pick one colour from a fixed palette: a wrapping row of round toggle buttons (`aria-pressed`, name = colour). `options`
carry `value`, `label` and `swatch`, a CSS colour that is data of the user, not a design token. The picked colour has a
ring, never the colour alone. A free colour is `<Input type="color">`, a label's mark beside its name is `ColorSwatch`.
