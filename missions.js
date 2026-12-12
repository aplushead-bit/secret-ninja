'use strict';

// Every mission can be completed through speech, writing, sign, or AAC.
// No mission requires touch, sight, hearing, standing, alcohol, or personal disclosure.
const words = `penguin pineapple helicopter dinosaur microwave suspicious ridiculous Antarctica conspiracy millionaire astronaut spaghetti volcano avocado giraffe tornado submarine crocodile unicorn kangaroo popcorn rainbow robot banana wizard vampire octopus waffle marshmallow raccoon pancake trampoline telescope mustache broccoli glitter mermaid potato cardboard toothbrush coconut jellyfish detective superhero dragon spaceship pizza squirrel umbrella muffin cactus lobster flamingo suitcase karaoke snowman magnet castle treasure pirate keyboard sandwich elephant coffee chocolate elevator vacuum pumpkin thunder cheesecake library refrigerator orchestra binoculars hammock pickle ballet compass dolphin iceberg accordion bicycle rocket waterfall skateboard lemonade walrus platypus parachute watermelon cinnamon caramel peppermint boomerang disco lasagna pretzel galaxy meteor alien werewolf zombie ghost witch princess knight samurai champion Olympics marathon baseball basketball tennis golf hockey volleyball bowling origami saxophone trumpet guitar piano violin banjo ukulele opera musical comedy documentary cartoon desert mountain rainforest beach island airport passport roadtrip cruise hotdog burrito taco nachos guacamole bagel cupcake donut vanilla blueberry espresso gingerbread fireworks moonlight rollercoaster teleportation mango tangerine papaya kiwi apricot pistachio hazelnut sunflower daffodil tulip daisy lavender sequoia bamboo bonsai toucan peacock otter hedgehog chameleon koala cheetah narwhal armadillo capybara`.split(/\s+/);

const actions = [
  'recommend a movie',
  'tell you a joke',
  'recommend a song',
  'name a fictional villain',
  'name three countries',
  'name a state capital',
  'tell you a fun fact',
  'name three animals',
  'recommend a restaurant',
  'name a childhood cartoon',
  'guess your favorite color',
  'name a board game',
  'describe an imaginary vacation',
  'name a famous scientist',
  'give an example of a palindrome',
  'name a holiday movie',
  'name a dessert',
  'name a musical instrument',
  'name three sports',
  'name a famous painting',
  'describe a superhero',
  'name a planet',
  'name a dog breed',
  'name a famous landmark',
  'tell you a riddle',
  'name a video game',
  'name a type of cheese',
  'name a fictional detective',
  'name a breakfast cereal',
  'name a constellation',
  'name a kitchen appliance',
  'name a type of dinosaur',
  'name a vegetable',
  'name a famous singer',
  'recommend a book',
  'name a flower',
  'name an ocean',
  'name a car brand',
  'name a type of pasta',
  'name a famous inventor',
  'invent a name for an imaginary band',
  'name two things that rhyme',
  'suggest a name for an imaginary pet',
  'invent a superhero power',
  'recommend a television show',
  'name something you could find on the moon',
  'describe an imaginary invention',
  'choose between time travel and teleportation',
  'name a fictional place',
  'suggest a silly ice cream flavor'
];

const missions = Object.freeze([
  ...Array.from(new Set(words)).map(word => `Get your target to use the word “${word}” naturally. Do not ask them to repeat it.`),
  ...actions.map(action => `Get your target to ${action}.`)
]);

module.exports = { missions };
