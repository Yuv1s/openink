# OpenInk's logo and colors

Status: approved by Yuvi on 2027-01-01.

## Why

Someone who gets a signing link has never heard of OpenInk. Yuvi wants them to not feel overwhelmed, to know exactly what to do because it works like apps they already use, and to trust it with any document. In his words: "simple straightforward guided and secure".

## Approaches

1. **The nib, in ink blue.** A pen tip that is also a shield with a keyhole, so it says "sign" and "safe" together. It is close to the blue OpenInk already has. Against it: pen tips are common among signing apps, so the shield and the keyhole have to set it apart.
2. **The drop, in green.** The friendliest. It says less about signing, and a green check can look like "done" before anything is signed.
3. **The line, in black and orange-red.** The simplest. It says the least about safety, and the orange-red is close to the color of errors.

**Yuvi picked the nib in ink blue** (2027-01-01).

For building it there were also two ways: give the app the logo, the colors and one new "next step" highlight, or redesign its screens around the brand. This is the first. The screens were designed and tested over three versions, and what was missing is a face and a clearer next step.

## The logo

- One drawing, used everywhere. Its keyhole runs down into the slit of the pen. The slit is a little wider than in the first picture, so it still shows at 16 pixels.
- In the app and on light backgrounds: the blue nib. In the dark: the lighter blue that buttons have there.
- As an icon (browser tab, home screen, Google's sign-in page): a white nib on a blue square.
- With the name: the nib, then "OpenInk" in Geist, the font the app already has.
- Nothing in it is taken from another signing product.

## The colors

| What | Color | Where |
| --- | --- | --- |
| Ink blue | `#20398A` | The main button, the selection, links' focus ring, the logo. In the dark, a lighter blue of the same hue. |
| Apricot | `#FFBE85` | Only ever "your next step is here". |
| Paper | `#F7F7F5` | The background, as now. |
| Greys | as now | Everything else. |

Measured contrast: white on ink blue 10.4, dark text on apricot 10.7. Apricot against white paper is only 1.6, so it never stands alone: the field keeps its blue outline and its words.

The inks people sign with don't change, and neither do the colors that tell signers apart.

## Where it shows

1. **The browser tab and the home screen.** An icon, where there is none now. Installed on a phone or a computer, OpenInk gets a proper icon too.
2. **Home and the Privacy page.** The nib beside the name at the top.
3. **The message that greets a signer.** The nib and the name above "it's your turn", so the first thing they see says whose app this is.
4. **The page being signed.** The field that "Next field" goes to is apricot with a stronger outline. The other fields keep their pale blue. When it is filled in, the next one turns apricot. Screen readers hear which one is next.
5. **The README**, and later Google's sign-in page, before Gmail sending is sent in for approval.

## Not part of this

- No new screens, and no change to how signing works.
- No claims such as "bank-level security". Where OpenInk says it is private, it says what is true.
- No picture for link previews in chats. That is a separate choice, because a preview of a signing link should give nothing away.
- No second font, and no animation of the logo.

## It is done when

- The icon is sharp in a browser tab, on a phone's home screen and in the install window, in light and dark.
- On a phone, a first-time signer's next field is the only apricot thing on the screen.
- Text and outlines pass WCAG AA in light and dark, and the next field can be told apart without color.
- OpenInk still works offline, with the new icons, and the exposure check passes.

## Left to the builder

How the icon files are made, the exact dark blue, and how "next" is worked out, as long as it is the same field that the button goes to.
