# R9lab software authorship

This policy covers the R9lab software. It does not decide authorship of a paper or credit for
a teardown dataset. Those are separate decisions. For dataset credit, see the
[R9lab codebook](https://docs.r9lab.io/project/codebook/).

## Who qualifies

Software authors make a substantial contribution to R9lab. The maintainer considers the work
itself and what it enables, not the number of commits. Work can qualify in any of these areas:

- **Design.** Shape a core part of the platform, such as the teardown workflow or data model.
- **Implementation.** Build or substantially improve a part of the software, its tests,
  documentation, or release tooling.
- **Maintenance.** Take on sustained work that keeps R9lab reliable, usable, or releasable.
- **Continuity.** Do substantial work that lets the project continue, such as setting up and
  testing a maintainer handover.

A code commit is not required. Smaller contributions can qualify together. Work that does
not meet the threshold can still be acknowledged.

## Credit for each release

Before tagging a release, the maintainer reviews the credit list with the people whose credit
would change and checks how they want to be named. An earlier contribution can still qualify
if the release depends on it. Changes apply to future releases and do not rewrite archived
author lists.

List the software authors in [CITATION.cff](CITATION.cff) for citation and under `author`
in [codemeta.json](codemeta.json). Acknowledge other software contributors in CodeMeta's
`contributor` field rather than adding them to the citation authors. Cite upstream software
separately where relevant.

## Corrections and disagreements

Open an issue or contact the maintainer privately using the contact in
[GOVERNANCE.md](GOVERNANCE.md#people). Describe the contribution and link to it if there is a
record. The maintainer explains the decision. If the disagreement concerns the maintainer's own
credit, ask the supervisor named in the governance document to arrange an independent review.

This policy adapts the [ReSA research software authorship recommendations](https://www.researchsoft.org/tf-authorship-contribution/authorship/).
