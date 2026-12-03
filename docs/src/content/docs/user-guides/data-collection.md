---
title: Data collection checklist
description: Notes, measurements, reference data and a final check for a solid R9lab record.
---

A good record captures what the product is, how it comes apart, and the evidence you collected.
Photos and notes are often worth more than a perfectly filled form.

## The workflow

Work through these guides in order. Each one is short.

1. [Add your first product](../first-product/): name it and photograph it intact.
1. [Add components](../components/): one child record for each meaningful part.
1. [Record materials](../materials/): what each part is made of, with quantities.
1. [Take and upload photos](../photos/): photos someone else can check, and the upload limits.

This page covers what runs through all four: notes, measurements, reference data and a final
check.

## Tips for recording

- Use parent-child product links to represent the physical breakdown of the object.
- Keep free-text notes for uncertainty, unusual joins, damage, or ambiguous materials.
- Use circularity notes for concise observations about recyclability, disassemblability, and
  remanufacturability. Leave them empty when there is no useful observation yet.
- Photograph anything a later reader might want to check.

:::note[Partial is fine]
If you are not sure, say so in the record. "Likely polypropylene, unconfirmed" is more useful than
a guess.
:::

## Good notes often include

- disassembly difficulty
- destructive versus non-destructive steps
- uncertainty about materials
- wear, damage, or contamination
- reasons for modeling decisions made while documenting the product

## Measurements

Physical properties are the item's overall size in centimetres (width, height, depth as it sits in
front of you) and its mass in grams. Enter what you measured. Leave a field empty rather than
typing `0`: empty means "not recorded", zero means a weightless or flat object. Sub-gram masses
(screws, clips) are fine as decimals.

The components list on a record adds up the weights of its components, each times its amount. A
component you weighed counts as a whole; one you did not weigh counts through its own components.
If some components have no weight, the list shows the total as "at least" and says how many are
missing.

### Weight checks

While you type a weight, the app compares it with the parent record and with the record's own
parts. A part cannot weigh more than what it is part of, and the parts cannot add up to much more
than the whole. Some checks stop the save, others only ask:

- **Stops the save:** a part heavier than its parent, an amount that makes the parts heavier than
  the parent, or parts that add up to more than 1.25 times the parent.
- **Asks you to check:** parts that add up to 1.15 to 1.25 times the parent, a weight about 10,
  100 or 1,000 times the parts with the same name, a weight under 1 mg or over a tonne.

When a decimal slip would explain the gap, the message names the weight that would fit. If the
weight is right, for example because the parent was weighed without a part, turn on **This weight
is right**. The save goes through and the record keeps a note that the weight was checked. A new
weight or amount clears that note. The mass check does not block a save for weights or amounts
already on the record.

A saved product's Properties section shows a **Mass check** for the whole product: the recorded
weight, what the parts add up to, the gap, and every check that fails at any level. It also counts
notes on placeholder names, duplicate names, parts with no weight or no material, and stand-in
bill-of-materials rows (42 g or 42 kg of material 1).

The circularity notes ask for three observations. *Disassemblability* is how easily the item comes
apart and whether doing so damages the parts: tools needed, glued or welded joins, and anything you
had to break. *Recyclability* and *remanufacturability* are the same kind of observation about the
materials and the reusable assemblies. Uncertain notes are welcome.

The [Glossary](../glossary/) defines every other term.

## Reference data

Use materials, categories, taxonomies, and product types when they improve consistency. If no entry
fits, leave the field empty rather than picking the closest match.

## Edit history

Tap the "Last updated" date on a product or component to see its edits, newest first: when each
was made, who made it, and which fields changed. It covers the record's own fields, not photos,
files, components or materials. The history starts with the release that added it, so older edits
are not listed. Edits are kept for two years.

The editor's name follows their profile settings. A correction by a moderator is shown as one,
without the moderator's name. The values an edit left behind are visible only to the owner and the
admins, through the API.

## Final check

- Check that each component sits under the right parent.
- Make sure important images are attached to the right record.
- Add missing notes while the work is still fresh.
- Pick a product type or material from the lists where one fits.
- Keep "unconfirmed" notes as they are. Do not replace them with guesses.
