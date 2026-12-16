"""Prepare a padded reference for the local face animator at its original scale."""
import numpy as np


def fill_side_padding(rgb):
    # Some portraits have solid-black pillarboxes baked into the input.
    # Mirror the adjoining background before the model can animate those seams.
    columns = np.flatnonzero(rgb.any(axis=(0, 2)))
    if not columns.size:
        return rgb
    left = int(columns[0])
    right = rgb.shape[1] - 1 - int(columns[-1])
    if left < 2 or abs(left - right) > 1 or max(left, right) > rgb.shape[1] // 4:
        return rgb
    return np.pad(rgb[:, left:rgb.shape[1] - right], ((0, 0), (left, right), (0, 0)), mode="reflect")
