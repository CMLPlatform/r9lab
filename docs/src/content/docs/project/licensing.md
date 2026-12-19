---
title: Licensing
description: How R9lab licenses its software, its API specification, and its dataset releases, and the two limits no licence changes.
---

R9lab licenses four layers separately. Which one applies depends on what you are reusing, not on
which repository you found it in.

| Layer                                                                                    | Licence                                                                         |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Platform software: the code behind the backend, app, website, and this docs site         | [AGPL-3.0-or-later](https://github.com/CMLPlatform/r9lab/blob/main/LICENSE)     |
| API specification: the OpenAPI schemas this repository generates, and their client types | [Apache-2.0](https://github.com/CMLPlatform/r9lab/blob/main/LICENSE-APACHE-2.0) |
| Site content: the writing on the docs site and on [r9lab.io](https://r9lab.io)           | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)                       |
| Curated dataset releases                                                                 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), planned              |

One file holds other people's data: `backend/app/api/application/resources/open_repair_summary.json`,
counts per product category derived from [Open Repair Data](https://openrepair.org/open-data/downloads/).
It stays under that data's licence, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/),
and never goes into a dataset release. The summary generator at
`backend/scripts/generate/build_open_repair_summary.py` pins the aggregate and the four
fault-coding inputs. When iFixit lookup is enabled, the repair guides come from iFixit under
CC BY-NC-SA 3.0. The R9lab server caches them in memory for up to 12 hours. The app does not save
these responses between sessions.

Code samples inside the documentation are **Apache-2.0**, not CC BY: a copied sample lands under
the same terms as a generated client. Whatever the layer, the R9lab name, logo, and wordmark are
**not licensed**; see [Names and marks](#names-and-marks) below.

## Why the API specification is carved out

The platform is copyleft, including over a network, so a hosted fork stays open. Applying that to
the API would make anyone writing a client, an importer, or a pipeline inherit obligations from a
file that only describes an interface. An interface description is thin copyright in any case:
[Directive 2009/24/EC art. 1(2)](https://eur-lex.europa.eu/eli/dir/2009/24/oj) excludes the ideas
and principles underlying a program's interfaces from protection.

We chose Apache-2.0 over a public-domain dedication because the carve-out also covers generated
TypeScript client types. Those are software, which Creative Commons advises against covering with a
CC licence, and Apache-2.0 carries an explicit patent grant.

**Generate a client from the public or device schema and you inherit no copyleft.**

The carve-out covers the two schemas this repository generates, `openapi.public.json` and
`openapi.device.json`. `openapi.r9cam.json` (the [r9cam API](/api/r9cam/)) is fetched
verbatim from the separate
[r9cam](https://github.com/CMLPlatform/r9cam) repository and carries
whatever licence that project sets, currently Apache-2.0 as well. Check there before reusing it.

## Dataset releases

Curated releases are planned under CC BY 4.0. No release has been published yet; see
[Dataset](/project/dataset/) for what a release will contain.

CC 4.0 licenses the EU *sui generis* database right (a separate right that protects databases) alongside copyright, so one instrument
covers both the structure of the database and its contents. Attribution is the whole obligation, which
keeps a release usable for machine-learning work.

## Site content

The writing on this docs site and on the main site (pages, guides, explanations, diagrams) is
CC BY 4.0. Quote it, translate it, teach from it, adapt it; credit R9lab and say if you changed it.
Copyleft obligations are about providing corresponding *source*, which means nothing for a
paragraph. Code samples are the exception: they are Apache-2.0 (see above), because Creative Commons
advises against covering software with a CC licence.

## Names and marks

**R9lab, the logo, and the wordmark are not covered by any licence on this page.** Neither AGPL,
Apache-2.0, nor CC BY grants rights in them; CC BY says so explicitly
([§2(b)(2)](https://creativecommons.org/licenses/by/4.0/legalcode#s2b)).

Reuse the software, the specification, the writing, and the data freely. Use the name and the mark
only to refer to this project, not to identify your own work as R9lab or to imply endorsement.
Nominative use (naming R9lab as a source, citing it, writing about it, showing a screenshot in a
paper or a talk) needs no permission.

## Two limits no licence changes

**Personal data is governed by the GDPR regardless of the licence.** A licence grants permissions
over material the licensor may lawfully distribute; it cannot make publication of personal data
lawful. What makes a release publishable is the sanitisation applied when building it, described in
[Security and hardening](/operations/security/), not the CC BY grant on top.

**CC BY grants no trademark rights**
([CC BY 4.0 §2(b)(2)](https://creativecommons.org/licenses/by/4.0/legalcode#s2b)). Teardown
photographs necessarily show brand marks and model numbers. The licence covers those images as
images; it licenses nothing about the marks in them.
