# Vision

This is where the factory is going, not a list of what it already does.

## What it is

The factory is an orchestrator. It helps one developer carry several tasks at the same time. They plan a task and at the end look at what came out, as code and as a working product. Agents do everything between those two points.

## Who it is for

One developer, on their own machine. Every colleague can run their own. It is not a shared service for a team.

## Who does what

- **The person** decides what to build, plans it with the help of an agent, and says at the end whether the result is good. They write no code and do no testing.
- **The factory** checks that the plan is clear before it starts. When something is missing, it asks then, not halfway through.
- **The agents** write the code, review it, test it and repair what was found.
- **At the end** the person gets a running version to try, a few sentences on what changed, and the places in the code worth a look. Each project chooses whether the person looks before or after the merge.

## How people work with it

From the dashboard or by talking. The agent in the conversation is one more user of the factory: it opens a task, plans it with the person, starts it, says how far it is and shows the result. It does this through the same actions the dashboard has, and under a name of its own. The decisions stay with the person. It can be any chat, and other programs can connect in the same way. The factory also works when nobody is online.

## How it works

1. **Quality is a floor, not an end in itself.** A task passes when another model has checked it, the tests pass and the project's rules are kept. Minor remarks do not hold it back.
2. **Above the floor it saves.** First the person's time, then the time to the result, then tokens.
3. **Code is always checked by a model that did not write it.**
4. **The factory copes by itself.** Someone steps in only in unusual cases, and at little cost. Once the same help is needed again, it becomes the factory's job.
5. **Everything can be set.** The steps, the agents, their models, effort and skills change per project, without a change of the program.
6. **A project brings its own rules.** They come before the factory's. The factory itself holds nothing written for one particular project.

## What it will not do

- It does not make product decisions for the person.
- It does not send code to a team's repository without the person's explicit yes.
- It does not replace the review by colleagues.

## Beyond programming

The promise is software. Still, the factory takes neither the language nor the kind of product for granted. With another workflow and other skills it can do other work too, as long as the result is files and it has a way to check them by itself.

## How we see whether it works

Statistics only, with no targets to reach:

- interventions per task, and who made them;
- the time from the start to the result;
- tokens and cost per task, with the conversations about it;
- errors found after the merge.
