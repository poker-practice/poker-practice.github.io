# Flop net

`flop.bin` tells the flop solver what each hand is worth when the turn card
comes (`src/flop_net.rs` reads it and describes the file). 1.19 million
numbers.

It was trained on [GTOpen leaf
values](https://huggingface.co/datasets/GTOpen/gtopen-leaf-values) by GTOpen,
licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The
net is a work derived from that dataset; GTOpen doesn't endorse it.
